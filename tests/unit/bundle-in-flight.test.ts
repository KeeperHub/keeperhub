import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Run = {
  executionId: string;
  hashes: string[];
  node?: { id: string; iterationIndex?: number };
  missed?: string;
  public?: { hash: string; kind: string; at: number; accepted?: boolean };
};

type PendingRow = {
  executionId: string;
  walletAddress: string;
  nonce: number;
  txHash: string;
  lastTargetBlock: number | null;
  bundleRuns: Run[];
  submittedAt: Date;
};

const h = vi.hoisted(() => ({
  // Pending bundle rows of the workflow from the last day.
  rows: [] as PendingRow[],
  // Rows whose history holds this run.
  replayRows: [] as {
    status: string;
    nonce: number;
    txHash: string;
    executionId: string;
    lastTargetBlock: number | null;
    bundleRuns: Run[];
  }[],
}));

vi.mock("@/lib/db", () => ({
  db: {
    // The run's start, then the replay query (it reads status), then the in-flight one.
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        where: async () => {
          if ("startedAt" in fields) {
            return [{ startedAt: new Date(0) }];
          }
          return "status" in fields ? h.replayRows : h.rows;
        },
      }),
    }),
  },
}));

import { bundleInFlight, type InFlight } from "@/lib/web3/bundles/in-flight";

const STEP = { executionId: "run-2", nodeId: "write-1" };

function row(
  executionId: string,
  lastTargetBlock: number,
  options: {
    ageMs?: number;
    nonce?: number;
    publicCopy?: Run["public"];
    wallet?: string;
  } = {}
): PendingRow {
  return {
    executionId,
    // Stored lower-cased; the step's address may be checksummed.
    walletAddress: options.wallet ?? "0xwallet",
    nonce: options.nonce ?? 5,
    txHash: "0xcc",
    lastTargetBlock,
    bundleRuns: [
      {
        executionId,
        hashes: ["0xcc", "0xcd"],
        ...(options.publicCopy && { public: options.publicCopy }),
      },
    ],
    submittedAt: new Date(Date.now() - (options.ageMs ?? 0)),
  };
}

const COPY = { hash: "0xcc", kind: "with-bundle", at: 0 };

function ownRow(
  status: "pending" | "confirmed" | "dropped",
  options: {
    node?: { id: string; iterationIndex?: number };
    txHash?: string;
    runs?: Run[];
  } = {}
) {
  const mine: Run = {
    executionId: "run-2",
    hashes: ["0xaa", "0xab"],
    node: options.node ?? { id: "write-1" },
  };
  return {
    status,
    nonce: 7,
    txHash: options.txHash ?? "0xaa",
    executionId: "run-2",
    lastTargetBlock: 105,
    bundleRuns: options.runs ?? [mine],
  };
}

async function inFlight(
  step: { executionId: string; nodeId: string; iterationIndex?: number } = STEP,
  latest: number | Error = 100,
  minedCount: number | Error = 5
): Promise<{ inFlight: InFlight; blockReads: number; countReads: number }> {
  let blockReads = 0;
  let countReads = 0;
  const result = await bundleInFlight({
    workflowId: "wf-1",
    chainId: 1,
    walletAddress: "0xWALLET",
    step,
    readLatestBlock: async () => {
      blockReads += 1;
      if (latest instanceof Error) {
        throw latest;
      }
      return latest;
    },
    readMinedCount: async () => {
      countReads += 1;
      if (minedCount instanceof Error) {
        throw minedCount;
      }
      return minedCount;
    },
  });
  return { inFlight: result, blockReads, countReads };
}

beforeEach(() => {
  h.rows = [];
  h.replayRows = [];
});

const NONE = { kind: "none" };

describe("bundleInFlight", () => {
  it("reads no block when no bundle row is pending", async () => {
    expect(await inFlight()).toEqual({
      inFlight: NONE,
      blockReads: 0,
      countReads: 0,
    });
  });

  it("is in flight while another run's window is open, with the nonce manager's margin", async () => {
    h.rows = [row("run-1", 102)];
    expect((await inFlight(STEP, 102)).inFlight).toEqual({
      kind: "other",
      untilBlock: 104,
    });
    // One past the last target: the nonce manager still keeps the row pending.
    expect((await inFlight(STEP, 103)).inFlight.kind).toBe("other");
    expect((await inFlight(STEP, 104)).inFlight.kind).toBe("other");
    expect((await inFlight(STEP, 105)).inFlight).toEqual(NONE);
  });

  it("ignores another step of the same run, which waits under the lock instead", async () => {
    h.rows = [row("run-2", 105)];
    h.replayRows = [ownRow("pending", { node: { id: "write-0" } })];
    expect(await inFlight()).toEqual({
      inFlight: NONE,
      blockReads: 0,
      countReads: 0,
    });
  });

  it("calls a pending row of the same step a replay, at any age, so it never signs twice", async () => {
    h.replayRows = [ownRow("pending")];
    expect(await inFlight()).toEqual({
      inFlight: { kind: "replay", nonce: 7 },
      blockReads: 0,
      countReads: 0,
    });
  });

  it("calls a confirmed row this step's bundle landed in a landed replay, at any age", async () => {
    h.replayRows = [ownRow("confirmed", { txHash: "0xab" })];
    expect((await inFlight()).inFlight).toEqual({
      kind: "replay",
      nonce: 7,
      landedHash: "0xab",
    });
  });

  it("calls a landing a replay when another run signed the same bytes first", async () => {
    // Same call, value and fees: one hash, owned by the older entry.
    h.replayRows = [
      ownRow("confirmed", {
        txHash: "0xaa",
        runs: [
          { executionId: "run-1", hashes: ["0xaa"], node: { id: "write-1" } },
          { executionId: "run-2", hashes: ["0xaa"], node: { id: "write-1" } },
        ],
      }),
    ];
    expect((await inFlight()).inFlight).toEqual({
      kind: "replay",
      nonce: 7,
      landedHash: "0xaa",
    });
  });

  it("signs again when the nonce went to someone else's hash (this bundle can no longer land)", async () => {
    h.replayRows = [ownRow("confirmed", { txHash: "0xother" })];
    expect((await inFlight()).inFlight).toEqual(NONE);
  });

  it("a landing outranks a dropped row of the same step, whatever order the rows come in", async () => {
    h.replayRows = [
      ownRow("dropped"),
      { ...ownRow("confirmed"), nonce: 6, txHash: "0xaa" },
    ];
    expect((await inFlight()).inFlight).toEqual({
      kind: "replay",
      nonce: 6,
      landedHash: "0xaa",
    });
  });

  it("a later send took over the row: this step's entry still answers its replay (its miss, its copy, else not-checked)", async () => {
    const takenOver = (extra: Partial<Run> = {}) => ({
      ...ownRow("pending"),
      executionId: "run-2",
      bundleRuns: [
        {
          executionId: "run-2",
          hashes: ["0xaa"],
          node: { id: "write-1" },
          ...extra,
        },
        { executionId: "run-2", hashes: ["0xbb"], node: { id: "write-9" } },
      ],
      txHash: "0xbb",
    });
    h.replayRows = [takenOver()];
    expect((await inFlight()).inFlight).toEqual({ kind: "replay", nonce: 7 });
    h.replayRows = [takenOver({ missed: "not-picked" })];
    expect((await inFlight()).inFlight).toEqual({
      kind: "replay",
      nonce: 7,
      missed: "not-picked",
    });
    h.replayRows = [takenOver({ public: { ...COPY, hash: "0xcc" } })];
    expect((await inFlight()).inFlight).toEqual({
      kind: "replay",
      nonce: 7,
      publicHash: "0xcc",
    });
    // A refused copy was never out: not-checked.
    h.replayRows = [
      takenOver({ public: { ...COPY, hash: "0xcc", accepted: false } }),
    ];
    expect((await inFlight()).inFlight).toEqual({ kind: "replay", nonce: 7 });
    // Another step's entry is not this one's.
    h.replayRows = [
      { ...takenOver(), bundleRuns: [takenOver().bundleRuns[1]] },
    ];
    expect((await inFlight()).inFlight).toEqual(NONE);
  });

  it("calls a dropped row of this step a replay, before or under the lock: it may have landed", async () => {
    h.replayRows = [ownRow("dropped")];
    expect((await inFlight()).inFlight).toEqual({ kind: "replay", nonce: 7 });
  });

  it("returns the miss a step decided for its dropped row", async () => {
    const decided = ownRow("dropped");
    h.replayRows = [
      {
        ...decided,
        bundleRuns: [{ ...decided.bundleRuns[0], missed: "not-picked" }],
      },
    ];
    expect((await inFlight()).inFlight).toEqual({
      kind: "replay",
      nonce: 7,
      missed: "not-picked",
    });
  });

  it("tells loop iterations of one node apart", async () => {
    h.replayRows = [
      ownRow("pending", { node: { id: "write-1", iterationIndex: 0 } }),
    ];
    expect((await inFlight({ ...STEP, iterationIndex: 1 })).inFlight).toEqual(
      NONE
    );
    expect((await inFlight({ ...STEP, iterationIndex: 0 })).inFlight.kind).toBe(
      "replay"
    );
  });

  it("names this step's own bundle before another run's: a landing is never lost to a skip", async () => {
    h.replayRows = [ownRow("pending")];
    h.rows = [row("run-1", 103)];
    expect((await inFlight()).inFlight).toEqual({ kind: "replay", nonce: 7 });
  });

  it("counts an unreadable block as in flight", async () => {
    h.rows = [row("run-1", 102)];
    expect((await inFlight(STEP, new Error("rpc down"))).inFlight.kind).toBe(
      "other"
    );
  });

  it("ends an ordinary row's skip with its window, a day-old copy row aside", async () => {
    h.rows = [row("run-1", 102, { ageMs: 10 * 60_000 })];
    expect((await inFlight(STEP, 101)).inFlight).toEqual(NONE);
  });

  it("skips behind another run's public copy until the wallet's mined count passes its nonce, with no block", async () => {
    h.rows = [row("run-1", 102, { ageMs: 60 * 60_000, publicCopy: COPY })];
    // Long past its window and its last target: still in flight while unmined.
    expect(await inFlight(STEP, 500, 5)).toEqual({
      inFlight: { kind: "other", publicHash: COPY.hash },
      blockReads: 0,
      countReads: 1,
    });
    expect((await inFlight(STEP, 500, 6)).inFlight).toEqual(NONE);
  });

  it("reads another wallet's mined count for its public copy, once per wallet", async () => {
    const counts: Record<string, number> = { "0xotherwallet": 103 };
    const reads: string[] = [];
    const ask = (rows: typeof h.rows) => {
      h.rows = rows;
      return bundleInFlight({
        workflowId: "wf-1",
        chainId: 1,
        walletAddress: "0xWALLET",
        step: STEP,
        readLatestBlock: () => Promise.resolve(500),
        readMinedCount: (wallet) => {
          reads.push(wallet);
          return Promise.resolve(counts[wallet] ?? 0);
        },
      });
    };
    const other = (nonce: number) =>
      row("run-1", 102, { nonce, publicCopy: COPY, wallet: "0xotherwallet" });
    // Nonce 102 is mined on the other wallet: not in flight.
    expect((await ask([other(102), other(101)])).kind).not.toBe("other");
    expect(reads).toEqual(["0xotherwallet"]);
    // Nonce 103 is not mined there yet: it blocks.
    expect(await ask([other(103)])).toEqual({
      kind: "other",
      publicHash: COPY.hash,
    });
  });

  it("counts an unreadable mined count as in flight behind a public copy", async () => {
    h.rows = [row("run-1", 102, { publicCopy: COPY })];
    expect((await inFlight(STEP, 500, new Error("rpc down"))).inFlight).toEqual(
      { kind: "other", publicHash: COPY.hash }
    );
  });

  it("ignores a public copy every endpoint refused: the row is a plain bundle again", async () => {
    h.rows = [
      row("run-1", 102, {
        ageMs: 60 * 60_000,
        publicCopy: { ...COPY, accepted: false },
      }),
    ];
    expect((await inFlight(STEP, 500, 5)).inFlight).toEqual(NONE);
  });

  it("returns the public hash for a replay of a pending row whose copy went out", async () => {
    const own = ownRow("pending");
    h.replayRows = [
      {
        ...own,
        bundleRuns: [
          { ...own.bundleRuns[0], public: { ...COPY, hash: "0xab" } },
        ],
      },
    ];
    expect((await inFlight()).inFlight).toEqual({
      kind: "replay",
      nonce: 7,
      publicHash: "0xab",
    });
  });

  it("returns the public hash for a dropped row whose copy went out", async () => {
    const own = ownRow("dropped");
    h.replayRows = [
      {
        ...own,
        bundleRuns: [
          { ...own.bundleRuns[0], public: { ...COPY, hash: "0xab" } },
        ],
      },
    ];
    expect((await inFlight()).inFlight).toEqual({
      kind: "replay",
      nonce: 7,
      publicHash: "0xab",
    });
  });

  it("returns fallback-refused as the miss, not the refused copy", async () => {
    const own = ownRow("dropped");
    h.replayRows = [
      {
        ...own,
        bundleRuns: [
          {
            ...own.bundleRuns[0],
            missed: "fallback-refused",
            public: { ...COPY, hash: "0xab", accepted: false },
          },
        ],
      },
    ];
    expect((await inFlight()).inFlight).toEqual({
      kind: "replay",
      nonce: 7,
      missed: "fallback-refused",
    });
  });
});
