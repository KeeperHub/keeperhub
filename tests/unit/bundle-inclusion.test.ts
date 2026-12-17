import { describe, expect, it } from "vitest";
import {
  BUNDLE_WINDOW_MARGIN_BLOCKS,
  MAX_BUNDLE_WINDOW_MS,
  type ReceiptView,
} from "@/lib/web3/bundles/bundle-history";
import {
  type InclusionReads,
  type WatchState,
  watchInclusion,
  watchPollMsOf,
} from "@/lib/web3/bundles/inclusion";
import {
  MAX_BUNDLE_BLOCKS,
  readBundleSettings,
} from "@/lib/web3/bundles/settings";

// Blocks the receipt index may lag the nonce before "used elsewhere".
const RECEIPT_LAG_BLOCKS = 2;
const NONCE = 7;
const HASHES = ["0xa1", "0xa2", "0xa3"];
const LAST_TARGET = 103;
const RECEIPT: NonNullable<ReceiptView> = {
  blockNumber: 102,
  status: 1,
  gasUsed: BigInt(21_000),
  gasPrice: BigInt(3),
};

// A chain that moves one block per poll, mining `minedHash` at `minedAt`.
function chain(options: {
  start?: number;
  minedAt?: number;
  minedHash?: string;
  // Receipt reads that come back empty once the nonce passed.
  receiptLag?: number;
  failFrom?: number;
}) {
  let block = options.start ?? 100;
  let polls = 0;
  let lag = options.receiptLag ?? 0;
  const calls: string[] = [];
  const reads: InclusionReads = {
    latestBlock: async () => {
      polls += 1;
      calls.push("block");
      if (options.failFrom !== undefined && polls >= options.failFrom) {
        throw new Error("rpc down");
      }
      block += 1;
      return block;
    },
    minedCountAt: async (at) => {
      calls.push(`nonce@${at}`);
      return options.minedAt !== undefined && at >= options.minedAt
        ? NONCE + 1
        : NONCE;
    },
    receipt: async (hash) => {
      calls.push(`receipt:${hash}`);
      if (lag > 0) {
        lag -= 1;
        return null;
      }
      return hash === options.minedHash ? RECEIPT : null;
    },
  };
  return { reads, calls };
}

const noSleep = async (): Promise<void> => undefined;
const watch = (reads: InclusionReads, windowEnd = Date.now() + 60_000) =>
  watchInclusion(
    {
      nonce: NONCE,
      hashes: HASHES,
      lastTarget: LAST_TARGET,
      pollMs: 1,
      windowEnd,
    },
    reads,
    noSleep
  );

describe("watchInclusion per new head", () => {
  // A head that moves every `pollsPerBlock` polls.
  function slowChain(
    pollsPerBlock: number,
    options: { minedAt?: number; minedHash?: string; receiptLag?: number } = {}
  ) {
    let polls = 0;
    let lag = options.receiptLag ?? 0;
    const calls: string[] = [];
    const reads: InclusionReads = {
      latestBlock: async () => {
        polls += 1;
        return 100 + Math.ceil(polls / pollsPerBlock);
      },
      minedCountAt: async (at) => {
        calls.push(`nonce@${at}`);
        return options.minedAt !== undefined && at >= options.minedAt
          ? NONCE + 1
          : NONCE;
      },
      receipt: async (hash) => {
        calls.push(`receipt:${hash}`);
        if (lag > 0) {
          lag -= 1;
          return null;
        }
        return hash === options.minedHash ? RECEIPT : null;
      },
    };
    return { reads, calls };
  }

  it("reads the nonce once per head, however often it polls", async () => {
    const { reads, calls } = slowChain(4);
    expect(await watch(reads)).toEqual({ kind: "not-included" });
    const nonceReads = calls.filter((c) => c.startsWith("nonce@"));
    expect(nonceReads).toEqual([...new Set(nonceReads)]);
  });

  it("decides at the same block as a poll per read: included the head it is mined at", async () => {
    const { reads, calls } = slowChain(3, { minedAt: 102, minedHash: "0xa2" });
    expect(await watch(reads)).toMatchObject({
      kind: "included",
      mined: { hash: "0xa2" },
    });
    expect(calls.filter((c) => c.startsWith("nonce@")).at(-1)).toBe(
      "nonce@102"
    );
  });

  it("keeps reading receipts on the same head once the nonce passed (a lagging index)", async () => {
    const { reads, calls } = slowChain(10, {
      minedAt: 101,
      minedHash: "0xa1",
      receiptLag: 3,
    });
    expect(await watch(reads)).toMatchObject({ kind: "included" });
    // Still at head 101: the receipt was found on a later poll of the same head. The head's count is read on
    // each poll (a sibling block may not use the nonce); the one RECEIPT_LAG_BLOCKS back only once.
    const nonceReads = calls.filter((c) => c.startsWith("nonce@"));
    expect(nonceReads.filter((c) => c !== "nonce@101")).toEqual([
      `nonce@${101 - RECEIPT_LAG_BLOCKS}`,
    ]);
    expect(nonceReads.filter((c) => c === "nonce@101").length).toBeGreaterThan(
      1
    );
  });

  it("polls every 3 s by default, a test's pollMs when set", () => {
    expect(watchPollMsOf({})).toBe(3000);
    expect(watchPollMsOf({ timing: { pollMs: 5 } })).toBe(5);
  });
});

describe("watchInclusion", () => {
  it.each([
    [101, "0xa1"],
    [102, "0xa2"],
    [103, "0xa3"],
  ])(
    "finds a hash mined at block %i, reading the nonce at the block it read",
    async (minedAt, minedHash) => {
      const { reads, calls } = chain({ minedAt, minedHash });
      const result = await watch(reads);
      expect(result).toMatchObject({
        kind: "included",
        mined: { hash: minedHash },
      });
      expect(calls.slice(0, 2)).toEqual(["block", "nonce@101"]);
      // Receipts are read only once the nonce has passed.
      const firstReceipt = calls.findIndex((c) => c.startsWith("receipt"));
      expect(calls[firstReceipt - 1]).toBe(`nonce@${minedAt}`);
    }
  );

  it("is not included only once two heads past the margin show the nonce unused", async () => {
    const { reads, calls } = chain({});
    expect(await watch(reads)).toEqual({ kind: "not-included" });
    const last = LAST_TARGET + BUNDLE_WINDOW_MARGIN_BLOCKS + 2;
    expect(calls.filter((c) => c.startsWith("nonce@")).at(-1)).toBe(
      `nonce@${last}`
    );
    expect(calls.some((c) => c.startsWith("receipt"))).toBe(false);
  });

  it("still finds a bundle mined in the last target that a node one block behind missed", async () => {
    // The nonce shows as used only at the margin's last block.
    const { reads } = chain({ minedAt: LAST_TARGET + 2, minedHash: "0xa3" });
    expect(await watch(reads)).toMatchObject({ kind: "included" });
  });

  it("waits out a lagging receipt index, counted in blocks, before calling the nonce used elsewhere", async () => {
    const lagging = chain({
      minedAt: 101,
      minedHash: "0xa2",
      // Two empty scans of three hashes: two blocks of lag.
      receiptLag: HASHES.length * RECEIPT_LAG_BLOCKS - 1,
    });
    expect(await watch(lagging.reads)).toMatchObject({ kind: "included" });

    const other = chain({ minedAt: 101, minedHash: "0xother" });
    const calls = other.calls;
    expect(await watch(other.reads)).toEqual({ kind: "used-elsewhere" });
    expect(calls.filter((c) => c.startsWith("nonce@")).at(-1)).toBe(
      `nonce@${101 + RECEIPT_LAG_BLOCKS}`
    );
  });

  describe("used elsewhere counts its lag from the chain, not from when the watch looked", () => {
    // Heads start+step, start+2*step, ... up to `stallAt`; the nonce is used by another transaction at `minedAt`.
    function jumpingChain(options: {
      start: number;
      step: number;
      minedAt: number;
      stallAt?: number;
      // minedCountAt throws for any block but the head just read.
      onlyHeadReadable?: boolean;
      // The count an inconsistent RPC gives for any block below the head.
      countBelowHead?: number;
      // 0xa2's receipt shows from this poll on (a lagging index).
      receiptFromPoll?: number;
    }) {
      let polls = 0;
      let head = options.start;
      const heads: number[] = [];
      const reads: InclusionReads = {
        latestBlock: async () => {
          polls += 1;
          head = Math.min(
            options.start + polls * options.step,
            options.stallAt ?? Number.POSITIVE_INFINITY
          );
          heads.push(head);
          return head;
        },
        minedCountAt: async (at) => {
          if (at > head) {
            throw new Error("header not found");
          }
          if (options.onlyHeadReadable && at !== head) {
            throw new Error("pruned");
          }
          if (options.countBelowHead !== undefined && at < head) {
            return options.countBelowHead;
          }
          return at >= options.minedAt ? NONCE + 1 : NONCE;
        },
        receipt: async (hash) =>
          options.receiptFromPoll !== undefined &&
          polls >= options.receiptFromPoll &&
          hash === "0xa2"
            ? RECEIPT
            : null,
      };
      return { reads, heads };
    }

    // The poll index it decides at: a later poll than the first that sees the nonce used, at a head at least
    // RECEIPT_LAG_BLOCKS past the nonce's block.
    function expectedDecision(options: {
      start: number;
      step: number;
      minedAt: number;
      stallAt?: number;
    }): number | undefined {
      const headAt = (poll: number): number =>
        Math.min(
          options.start + (poll + 1) * options.step,
          options.stallAt ?? Number.POSITIVE_INFINITY
        );
      let firstSight: number | undefined;
      for (let poll = 0; poll < 100; poll += 1) {
        if (
          firstSight !== undefined &&
          headAt(poll) >= options.minedAt + RECEIPT_LAG_BLOCKS
        ) {
          return poll;
        }
        if (firstSight === undefined && headAt(poll) >= options.minedAt) {
          firstSight = poll;
        }
      }
      return;
    }

    it("decides on the first later poll at least the lag past the nonce's block", async () => {
      for (const start of [100, 101, 103, 106, 110]) {
        for (const step of [1, 2, 3, 7]) {
          for (const minedAt of [101, 102, 104]) {
            for (const stallAt of [
              undefined,
              minedAt,
              minedAt + 1,
              minedAt + 2,
              minedAt + 5,
            ]) {
              const shape = { start, step, minedAt, stallAt };
              const { reads, heads } = jumpingChain(shape);
              const decidesAt = expectedDecision(shape);
              const label = JSON.stringify(shape);
              if (decidesAt === undefined) {
                // Short: it can only end undecided, at the window's end.
                const result = await watch(reads, Date.now() + 20);
                expect(result.kind, label).toBe("undecided");
              } else {
                const result = await watch(reads, Date.now() + 2000);
                expect(result, label).toEqual({ kind: "used-elsewhere" });
                expect(heads.length - 1, label).toBe(decidesAt);
              }
            }
          }
        }
      }
    });

    it("never decides on the poll that first sees the nonce used, even with the lag met; the next poll does", async () => {
      const { reads, heads } = jumpingChain({
        start: 108,
        step: 1,
        minedAt: 101,
        stallAt: 109,
      });
      expect(await watch(reads, Date.now() + 2000)).toEqual({
        kind: "used-elsewhere",
      });
      // The chain stalled: the second read of the same head decides.
      expect(heads).toEqual([109, 109]);
    });

    it("is included when our receipt shows on the poll after the first sight", async () => {
      const { reads, heads } = jumpingChain({
        start: 108,
        step: 1,
        minedAt: 101,
        stallAt: 109,
        receiptFromPoll: 2,
      });
      expect(await watch(reads, Date.now() + 2000)).toMatchObject({
        kind: "included",
        mined: { hash: "0xa2" },
      });
      expect(heads).toEqual([109, 109]);
    });

    it("decides one head sooner when the nonce was first seen a block after it was used", async () => {
      // Used at 101, first seen at 102: the read at 103 - 2 shows it used at 101.
      const { reads, heads } = jumpingChain({
        start: 101,
        step: 1,
        minedAt: 101,
      });
      expect(await watch(reads, Date.now() + 2000)).toEqual({
        kind: "used-elsewhere",
      });
      expect(heads).toEqual([102, 103]);
    });

    it("a stalled head within the lag of the nonce's block stays undecided: the receipt index may still lag", async () => {
      const { reads } = jumpingChain({
        start: 101,
        step: 1,
        minedAt: 101,
        stallAt: 102,
      });
      expect((await watch(reads, Date.now() + 20)).kind).toBe("undecided");
    });

    it("with earlier blocks unreadable, counts from the first head that showed the nonce used", async () => {
      const { reads, heads } = jumpingChain({
        start: 110,
        step: 1,
        minedAt: 101,
        onlyHeadReadable: true,
      });
      expect(await watch(reads, Date.now() + 2000)).toEqual({
        kind: "used-elsewhere",
      });
      expect(heads).toEqual([111, 112, 113]);
    });

    it("ignores an earlier count above the head's and counts from the heads it saw", async () => {
      const { reads, heads } = jumpingChain({
        start: 110,
        step: 1,
        minedAt: 101,
        countBelowHead: NONCE + 2,
      });
      expect(await watch(reads, Date.now() + 2000)).toEqual({
        kind: "used-elsewhere",
      });
      expect(heads).toEqual([111, 112, 113]);
    });

    it("ends undecided when it first sees the nonce used on its last poll before the window ends", async () => {
      const { reads, heads } = jumpingChain({
        start: 108,
        step: 1,
        minedAt: 101,
        stallAt: 109,
      });
      const result = await watchInclusion(
        {
          nonce: NONCE,
          hashes: HASHES,
          lastTarget: LAST_TARGET,
          pollMs: 10_000,
          windowEnd: Date.now() + 500,
        },
        reads,
        // Wakes well past the window's end, so the first poll is its last.
        (ms) => new Promise((resolve) => setTimeout(resolve, ms + 100))
      );
      expect(result).toEqual({ kind: "undecided", error: undefined });
      expect(heads).toEqual([109]);
    });
  });

  describe("after a reorg undoes the nonce's use", () => {
    // Per poll: the head, and the first block at which the nonce shows used on that poll's chain (none: unused).
    function reorgChain(
      // fail: the poll's head read throws (an RPC error).
      polls: { head: number; usedFrom?: number; fail?: boolean }[],
      receiptFromPoll?: number
    ) {
      let poll = 0;
      const heads: number[] = [];
      // The entry for the poll just made (the last one repeats); the first before any poll.
      const current = () =>
        polls[Math.max(0, Math.min(poll, polls.length) - 1)];
      const reads: InclusionReads = {
        latestBlock: async () => {
          poll += 1;
          if (current().fail) {
            throw new Error("rpc down");
          }
          heads.push(current().head);
          return current().head;
        },
        minedCountAt: async (at) => {
          const { head, usedFrom } = current();
          if (at > head) {
            throw new Error("header not found");
          }
          return usedFrom !== undefined && at >= usedFrom ? NONCE + 1 : NONCE;
        },
        receipt: async (hash) =>
          receiptFromPoll !== undefined &&
          poll >= receiptFromPoll &&
          hash === "0xa2"
            ? RECEIPT
            : null,
      };
      return { reads, heads };
    }

    // Targets far ahead, so a head with the nonce unused never decides not-included.
    const watchFar = (reads: InclusionReads, windowEnd: number) =>
      watchInclusion(
        {
          nonce: NONCE,
          hashes: HASHES,
          lastTarget: 200,
          pollMs: 1,
          windowEnd,
        },
        reads,
        (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      );

    it("treats the next sighting as a first sight: our late receipt on the poll after it is included", async () => {
      const { reads, heads } = reorgChain(
        [
          { head: 110, usedFrom: 110 },
          { head: 111 },
          { head: 112, usedFrom: 112 },
          { head: 112, usedFrom: 112 },
        ],
        4
      );
      expect(await watchFar(reads, Date.now() + 2000)).toMatchObject({
        kind: "included",
        mined: { hash: "0xa2" },
      });
      expect(heads).toEqual([110, 111, 112, 112]);
    });

    // The test targets: a head above LAST_TARGET + BUNDLE_WINDOW_MARGIN_BLOCKS is past the margin.
    const past = LAST_TARGET + BUNDLE_WINDOW_MARGIN_BLOCKS + 1;
    const watchNear = (reads: InclusionReads, windowEnd: number) =>
      watchInclusion(
        {
          nonce: NONCE,
          hashes: HASHES,
          lastTarget: LAST_TARGET,
          pollMs: 1,
          windowEnd,
        },
        reads,
        (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      );

    it("never calls a miss on one unused read past the margin: our transaction on the next head is included", async () => {
      // A lagging node answers first; the next head shows our transaction at the nonce.
      const { reads, heads } = reorgChain(
        [{ head: past }, { head: past + 1, usedFrom: past + 1 }],
        2
      );
      expect(await watchNear(reads, Date.now() + 2000)).toMatchObject({
        kind: "included",
        mined: { hash: "0xa2" },
      });
      expect(heads).toEqual([past, past + 1]);
    });

    it("never completes a miss on the same head: a stalled head past the margin ends undecided", async () => {
      const { reads, heads } = reorgChain([{ head: past }]);
      expect((await watchNear(reads, Date.now() + 50)).kind).toBe("undecided");
      expect(heads.length).toBeGreaterThan(2);
      expect(new Set(heads)).toEqual(new Set([past]));
    });

    it("calls the miss on the first higher head that shows the nonce unused", async () => {
      const { reads, heads } = reorgChain([
        { head: past },
        { head: past },
        { head: past },
        { head: past + 1 },
      ]);
      expect(await watchNear(reads, Date.now() + 2000)).toEqual({
        kind: "not-included",
      });
      expect(heads).toEqual([past, past, past, past + 1]);
    });

    it("starts the pair over after a read that shows the nonce used", async () => {
      // Unused, used (not ours, no receipt), then unused on two higher heads: the miss is called on the fourth.
      const { reads, heads } = reorgChain([
        { head: past },
        { head: past + 1, usedFrom: past + 1 },
        { head: past + 2 },
        { head: past + 3 },
      ]);
      expect(await watchNear(reads, Date.now() + 2000)).toEqual({
        kind: "not-included",
      });
      expect(heads).toEqual([past, past + 1, past + 2, past + 3]);
    });

    it("starts the pair over after an unused read at or below the margin", async () => {
      const { reads, heads } = reorgChain([
        { head: past },
        { head: past - 1 },
        { head: past + 1 },
        { head: past + 2 },
      ]);
      expect(await watchNear(reads, Date.now() + 2000)).toEqual({
        kind: "not-included",
      });
      expect(heads).toEqual([past, past - 1, past + 1, past + 2]);
    });

    it("keeps the pair across a failed poll: an error is not a read", async () => {
      const { reads, heads } = reorgChain([
        { head: past },
        { head: past + 1, fail: true },
        { head: past + 1 },
      ]);
      expect(await watchNear(reads, Date.now() + 2000)).toEqual({
        kind: "not-included",
      });
      expect(heads).toEqual([past, past + 1]);
    });

    it("never completes a miss on a head that went backwards", async () => {
      const { reads, heads } = reorgChain([
        { head: past + 2 },
        { head: past + 1 },
        { head: past + 2 },
        { head: past + 3 },
      ]);
      expect(await watchNear(reads, Date.now() + 2000)).toEqual({
        kind: "not-included",
      });
      expect(heads).toEqual([past + 2, past + 1, past + 2, past + 3]);
    });

    it("is undecided when the window ends after one unused read past the margin", async () => {
      const { reads, heads } = reorgChain([{ head: past }]);
      const result = await watchInclusion(
        {
          nonce: NONCE,
          hashes: HASHES,
          lastTarget: LAST_TARGET,
          pollMs: 10_000,
          windowEnd: Date.now() + 500,
        },
        reads,
        // Wakes well past the window's end, so the first poll is its last.
        (ms) => new Promise((resolve) => setTimeout(resolve, ms + 100))
      );
      expect(result).toEqual({ kind: "undecided", error: undefined });
      expect(heads).toEqual([past]);
    });

    it("never decides on a sibling block at the same height where the nonce is unused", async () => {
      // First seen at 112, used from 110 (the lag already met); then a sibling 112 where it is not used.
      const { reads, heads } = reorgChain([
        { head: 112, usedFrom: 110 },
        { head: 112 },
      ]);
      expect((await watchFar(reads, Date.now() + 50)).kind).toBe("undecided");
      expect(heads.slice(0, 2)).toEqual([112, 112]);
    });

    it("never takes a head read with the nonce unused as used on a later poll of the same head", async () => {
      // Used at 110 on the first chain; from the third poll on, a chain where it is not used.
      const { reads, heads } = reorgChain([
        { head: 110, usedFrom: 110 },
        { head: 111, usedFrom: 110 },
        { head: 112 },
        { head: 112 },
      ]);
      expect((await watchFar(reads, Date.now() + 20)).kind).toBe("undecided");
      expect(heads.slice(0, 4)).toEqual([110, 111, 112, 112]);
    });
  });

  it("never decides from wall time: an unreadable chain is undecided at the window's end", async () => {
    const { reads } = chain({ failFrom: 1 });
    const result = await watch(reads, Date.now() + 5);
    expect(result).toMatchObject({ kind: "undecided" });
    expect((result as { error?: Error }).error?.message).toBe("rpc down");
  });

  it("keeps polling a stalled chain until the window ends, then is undecided", async () => {
    let polls = 0;
    const reads: InclusionReads = {
      latestBlock: async () => {
        polls += 1;
        return LAST_TARGET;
      },
      minedCountAt: async () => NONCE,
      receipt: async () => null,
    };
    const started = Date.now();
    const result = await watchInclusion(
      {
        nonce: NONCE,
        hashes: HASHES,
        lastTarget: LAST_TARGET,
        pollMs: 5,
        windowEnd: started + 40,
      },
      reads
    );
    expect(result).toEqual({ kind: "undecided", error: undefined });
    expect(polls).toBeGreaterThan(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("bundle window", () => {
  // Mainnet slots, the only network bundles go to.
  const SLOT_MS = 12_000;

  it("fits the most targets a step may pick plus the decision margin inside the row's window", () => {
    const most = readBundleSettings({ bundleBlocks: MAX_BUNDLE_BLOCKS });
    expect(readBundleSettings({ bundleBlocks: MAX_BUNDLE_BLOCKS + 1 }).ok).toBe(
      false
    );
    const blocks = most.ok ? most.settings.blocks : 0;
    expect(blocks).toBe(MAX_BUNDLE_BLOCKS);
    // The window is derived from MAX_BUNDLE_BLOCKS, so this holds for any cap:
    // the derivation protects the window; this pins the arithmetic.
    expect((blocks + BUNDLE_WINDOW_MARGIN_BLOCKS + 1) * SLOT_MS).toBeLessThan(
      MAX_BUNDLE_WINDOW_MS
    );
  });
});

describe("watchInclusion stopping at the first miss (the public fallback's check)", () => {
  const PAST = LAST_TARGET + BUNDLE_WINDOW_MARGIN_BLOCKS + 1;
  // Heads in order (the last one repeats); the nonce is never used.
  function heads(list: number[]) {
    let poll = 0;
    const reads: InclusionReads = {
      latestBlock: async () => {
        poll += 1;
        return list[Math.min(poll, list.length) - 1];
      },
      minedCountAt: async () => NONCE,
      receipt: async () => null,
    };
    return reads;
  }
  const watchFrom = (
    reads: InclusionReads,
    state: WatchState,
    stopAtFirstMiss: boolean,
    windowEnd = Date.now() + 2000
  ) => {
    const options = {
      nonce: NONCE,
      hashes: HASHES,
      lastTarget: LAST_TARGET,
      pollMs: 1,
      windowEnd,
    };
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));
    return stopAtFirstMiss
      ? watchInclusion({ ...options, stopAtFirstMiss }, reads, sleep, state)
      : watchInclusion(options, reads, sleep, state);
  };

  it("stops at the first unused read past the margin; resumed, a higher head confirms the miss", async () => {
    const reads = heads([PAST - 1, PAST, PAST + 1]);
    const state: WatchState = {};
    expect(await watchFrom(reads, state, true)).toEqual({
      kind: "miss-pending",
    });
    expect(state.missHead).toBe(PAST);
    expect(await watchFrom(reads, state, false)).toEqual({
      kind: "not-included",
    });
  });

  it("resumed on a stalled head, never confirms the miss: undecided", async () => {
    const reads = heads([PAST]);
    const state: WatchState = {};
    expect((await watchFrom(reads, state, true)).kind).toBe("miss-pending");
    expect((await watchFrom(reads, state, false, Date.now() + 50)).kind).toBe(
      "undecided"
    );
  });
});

describe("the public fallback's two slots (arithmetic on the constants only)", () => {
  const SLOT_MS = 12_000;

  it("arithmetic only: with the most targets, a check at the first head past the margin leaves two slots", () => {
    // The last target at most MAX_BUNDLE_BLOCKS slots in; the first head past the margin after it.
    const checkAt =
      (MAX_BUNDLE_BLOCKS + BUNDLE_WINDOW_MARGIN_BLOCKS + 1) * SLOT_MS;
    expect(MAX_BUNDLE_WINDOW_MS - checkAt).toBeGreaterThan(2 * SLOT_MS);
    // A head later (the confirmed miss) would leave none to spare.
    expect(MAX_BUNDLE_WINDOW_MS - checkAt - SLOT_MS).toBeLessThanOrEqual(
      2 * SLOT_MS
    );
  });
});

describe("watchInclusion with a public copy out", () => {
  const watchPublic = (reads: InclusionReads, windowEnd: number) =>
    watchInclusion(
      {
        nonce: NONCE,
        hashes: HASHES,
        lastTarget: LAST_TARGET,
        pollMs: 1,
        windowEnd,
        publicOut: true,
      },
      reads,
      noSleep
    );

  it("never says not-included past the targets: it keeps watching for the pool", async () => {
    const { reads } = chain({ minedAt: 130, minedHash: "0xa1" });
    const result = await watchPublic(reads, Date.now() + 60_000);
    expect(result).toMatchObject({ kind: "included", mined: { hash: "0xa1" } });
  });

  it("ends undecided at the window's end when nothing is mined", async () => {
    const { reads } = chain({});
    const result = await watchPublic(reads, Date.now() + 50);
    expect(result.kind).toBe("undecided");
  });

  it("still reports used elsewhere on another transaction at the nonce", async () => {
    const { reads } = chain({ minedAt: 120 });
    const result = await watchPublic(reads, Date.now() + 60_000);
    expect(result.kind).toBe("used-elsewhere");
  });
});
