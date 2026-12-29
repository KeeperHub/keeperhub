import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logging", () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));

const { mockSafeFetch, mockSendBundle, mockLoadChainBuilders, fakeDb } =
  vi.hoisted(() => {
    const state = {
      due: [] as Record<string, unknown>[],
      inserted: [] as Record<string, unknown>[],
      updates: [] as Record<string, unknown>[],
      deletes: 0,
      lostRace: false,
    };
    const fakeDb = {
      state,
      insert: () => ({
        values: (rows: Record<string, unknown>[]) => ({
          onConflictDoNothing: () => {
            state.inserted.push(...rows);
            return Promise.resolve();
          },
        }),
      }),
      delete: () => ({
        where: () => {
          state.deletes += 1;
          return Promise.resolve();
        },
      }),
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: () => Promise.resolve(state.due) }),
          }),
        }),
      }),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: () => {
              state.updates.push(values);
              return Promise.resolve(state.lostRace ? [] : [{ attempts: 1 }]);
            },
          }),
        }),
      }),
    };
    return {
      mockSafeFetch: vi.fn(),
      mockSendBundle: vi.fn(),
      mockLoadChainBuilders: vi.fn(),
      fakeDb,
    };
  });
vi.mock("@/lib/db", () => ({ db: fakeDb }));
vi.mock("@/lib/safe-fetch", () => ({ safeFetch: mockSafeFetch }));
vi.mock("@/lib/web3/bundles/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/web3/bundles/client")>();
  return { ...actual, sendBundle: mockSendBundle };
});
vi.mock("@/lib/web3/bundles/builders", () => ({
  loadChainBuilders: mockLoadChainBuilders,
}));

import {
  MAX_TRACE_READS,
  readBundleStats,
  sendTrackedBundles,
  sweepBundleTraces,
  traceableBundleBuilders,
  trackedBundleBuildersFor,
} from "@/lib/web3/bundles/bundle-trace";

const HASH_A = `0x${"a".repeat(64)}`;
const TITAN = { name: "titan", url: "https://titan.example" };
const BEAVER = { name: "beaverbuild", url: "https://beaver.example" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  mockSafeFetch.mockReset();
  mockSendBundle.mockReset();
  mockLoadChainBuilders.mockReset();
  fakeDb.state.due = [];
  fakeDb.state.inserted = [];
  fakeDb.state.updates = [];
  fakeDb.state.deletes = 0;
  fakeDb.state.lostRace = false;
});

describe("which builders get a tracked bundle", () => {
  it("keeps only builders with a status API that the step also sends raw to", () => {
    expect(
      traceableBundleBuilders([TITAN, BEAVER], {
        titan: "https://raw.example",
        beaverbuild: "https://raw.example",
      })
    ).toEqual([TITAN]);
    expect(traceableBundleBuilders([TITAN], { beaverbuild: "x" })).toEqual([]);
  });

  it("returns none when the chain lookup fails", async () => {
    mockLoadChainBuilders.mockRejectedValue(new Error("db down"));
    expect(await trackedBundleBuildersFor(1, { titan: "x" })).toEqual([]);
  });
});

describe("sendTrackedBundles", () => {
  const searcher = ethers.Wallet.createRandom();
  const send = {
    builders: [TITAN],
    signedHex: "0x02ab",
    txHash: `0x${"B".repeat(64)}`,
    chainId: 1,
    targetBlock: 100,
    searcher,
  };

  it("sends one transaction for the target block and records each bundle hash", async () => {
    mockSendBundle.mockResolvedValue([
      { builder: "titan", delivery: "accepted", bundleHash: HASH_A },
    ]);

    await sendTrackedBundles(send);

    expect(mockSendBundle).toHaveBeenCalledWith({
      builders: [TITAN],
      signedTxs: ["0x02ab"],
      targetBlock: 100,
      searcher,
    });
    expect(fakeDb.state.inserted).toEqual([
      {
        builder: "titan",
        bundleHash: HASH_A,
        chainId: 1,
        txHash: `0x${"b".repeat(64)}`,
        targetBlock: 100,
      },
    ]);
  });

  it("records nothing for an answer without a bundle hash, and never throws", async () => {
    mockSendBundle.mockResolvedValueOnce([
      { builder: "titan", delivery: "unknown", error: "no answer in time" },
    ]);
    await sendTrackedBundles(send);
    mockSendBundle.mockRejectedValueOnce(new Error("signing failed"));
    await expect(sendTrackedBundles(send)).resolves.toBeUndefined();

    expect(fakeDb.state.inserted).toEqual([]);
  });
});

describe("readBundleStats", () => {
  it("reads Titan's status and scrubs its error", async () => {
    mockSafeFetch.mockResolvedValue(
      jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: {
          status: "SimulationFail",
          error: `BundleRevert. Reverting Hash: 0x${"c".repeat(80)}`,
        },
      })
    );

    expect(await readBundleStats("titan", HASH_A)).toEqual({
      kind: "status",
      status: "SimulationFail",
      error: "BundleRevert. Reverting Hash: [redacted]",
    });
    const [url, init] = mockSafeFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://stats.titanbuilder.xyz");
    expect(JSON.parse(String(init.body))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "titan_getBundleStats",
      params: [{ bundleHash: HASH_A }],
    });
  });

  it("has no status for a null result, an error answer, an HTTP error or an unknown status", async () => {
    mockSafeFetch
      .mockResolvedValueOnce(jsonResponse({ jsonrpc: "2.0", result: null }))
      .mockResolvedValueOnce(
        jsonResponse({ jsonrpc: "2.0", error: { code: -1, message: "nope" } })
      )
      .mockResolvedValueOnce(jsonResponse({}, 503))
      .mockResolvedValueOnce(
        jsonResponse({ jsonrpc: "2.0", result: { status: "Weird" } })
      );

    expect(await readBundleStats("titan", HASH_A)).toEqual({ kind: "none" });
    expect(await readBundleStats("titan", HASH_A)).toEqual({
      kind: "none",
      error: "nope",
    });
    expect(await readBundleStats("titan", HASH_A)).toEqual({
      kind: "none",
      error: "HTTP 503",
    });
    expect(await readBundleStats("titan", HASH_A)).toEqual({
      kind: "none",
      error: "unknown status",
    });
  });

  it("reads nothing for a builder without a status API", async () => {
    expect((await readBundleStats("beaverbuild", HASH_A)).kind).toBe("none");
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });
});

describe("sweepBundleTraces", () => {
  const now = new Date("2026-12-29T12:00:00Z");
  const trace = (attempts: number): Record<string, unknown> => ({
    builder: "titan",
    bundleHash: HASH_A,
    txHash: `0x${"b".repeat(64)}`,
    targetBlock: 100,
    attempts,
  });

  it("settles a bundle once the builder gives a status", async () => {
    fakeDb.state.due = [trace(0)];
    const read = vi
      .fn()
      .mockResolvedValue({ kind: "status", status: "SimulationPass" });

    const sweep = await sweepBundleTraces(now, Date.now() + 60_000, read);

    expect(sweep).toEqual({ read: 1, settled: 1 });
    expect(fakeDb.state.deletes).toBe(1);
    expect(fakeDb.state.updates).toEqual([
      { attempts: 1, error: null, checkedAt: now, status: "SimulationPass" },
    ]);
  });

  it("reads again later without a status, and settles with none on the last read", async () => {
    const read = vi.fn().mockResolvedValue({ kind: "none" });
    fakeDb.state.due = [trace(0)];
    await sweepBundleTraces(now, Date.now() + 60_000, read);
    fakeDb.state.due = [trace(MAX_TRACE_READS - 1)];
    const last = await sweepBundleTraces(now, Date.now() + 60_000, read);

    expect(fakeDb.state.updates[0]).toEqual({ attempts: 1, error: null });
    expect(fakeDb.state.updates[1]).toEqual({
      attempts: MAX_TRACE_READS,
      error: "no status after the last read",
      checkedAt: now,
      status: null,
    });
    expect(last.settled).toBe(1);
  });

  it("does not count a bundle an overlapping run already read", async () => {
    fakeDb.state.due = [trace(0)];
    fakeDb.state.lostRace = true;
    const read = vi
      .fn()
      .mockResolvedValue({ kind: "status", status: "Submitted" });

    const sweep = await sweepBundleTraces(now, Date.now() + 60_000, read);

    expect(sweep).toEqual({ read: 1, settled: 0 });
  });

  it("reads nothing past its deadline", async () => {
    fakeDb.state.due = [trace(0)];
    const read = vi.fn();

    const sweep = await sweepBundleTraces(now, Date.now() - 1, read);

    expect(read).not.toHaveBeenCalled();
    expect(sweep).toEqual({ read: 0, settled: 0 });
  });
});
