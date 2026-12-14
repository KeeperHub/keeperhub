import type { ethers } from "ethers";
import { describe, expect, it, vi } from "vitest";
import {
  FINALIZED_FAILURES_BEFORE_FALLBACK,
  FINALIZED_FALLBACK_DEPTH,
  FallbackParkedLogStore,
  MAX_CONFIRMATIONS,
  MemoryParkedLogStore,
  type ParkedLog,
  type ParkedLogStore,
  finalizedThreshold,
  isDue,
  parseConfirmations,
  toParkedLog,
} from "../../src/chains/confirmation-gate";

const HASH = `0x${"A".repeat(64)}`;
const TX = `0x${"B".repeat(64)}`;

function rawLog(overrides: Record<string, unknown> = {}): ethers.Log {
  return {
    blockNumber: "0x64",
    blockHash: HASH,
    transactionHash: TX,
    logIndex: "0x2",
    ...overrides,
  } as unknown as ethers.Log;
}

function parked(key: string, blockNumber: number): ParkedLog {
  return {
    key,
    subscriberId: "wf",
    blockNumber,
    blockHash: HASH.toLowerCase(),
    log: rawLog(),
    parkedAt: 0,
  };
}

describe("parseConfirmations", () => {
  it("treats a missing value as 0", () => {
    expect(parseConfirmations(undefined)).toBe(0);
    expect(parseConfirmations("")).toBe(0);
  });

  it("accepts numbers, integer strings and finalized", () => {
    expect(parseConfirmations(3)).toBe(3);
    expect(parseConfirmations(" 12 ")).toBe(12);
    expect(parseConfirmations("finalized")).toBe("finalized");
    expect(parseConfirmations(MAX_CONFIRMATIONS)).toBe(MAX_CONFIRMATIONS);
  });

  it("rejects negatives, fractions, out-of-range values and other strings", () => {
    expect(parseConfirmations(-1)).toBeNull();
    expect(parseConfirmations(1.5)).toBeNull();
    expect(parseConfirmations("1.5")).toBeNull();
    expect(parseConfirmations(MAX_CONFIRMATIONS + 1)).toBeNull();
    expect(parseConfirmations("safe")).toBeNull();
  });
});

describe("isDue", () => {
  it("needs the head N blocks past the log", () => {
    expect(isDue(100, 3, 102, null)).toBe(false);
    expect(isDue(100, 3, 103, null)).toBe(true);
  });

  it("needs a known finalized threshold at or above the log", () => {
    expect(isDue(100, "finalized", 500, null)).toBe(false);
    expect(isDue(100, "finalized", 500, 99)).toBe(false);
    expect(isDue(100, "finalized", 500, 100)).toBe(true);
  });
});

describe("finalizedThreshold", () => {
  it("uses the reported height when there is one", () => {
    expect(finalizedThreshold(90, 0, 200)).toBe(90);
  });

  it("waits while the node has not failed often enough", () => {
    expect(
      finalizedThreshold(null, FINALIZED_FAILURES_BEFORE_FALLBACK - 1, 200),
    ).toBeNull();
  });

  it("falls back to a fixed depth once the node keeps failing", () => {
    expect(
      finalizedThreshold(null, FINALIZED_FAILURES_BEFORE_FALLBACK, 200),
    ).toBe(200 - FINALIZED_FALLBACK_DEPTH);
  });
});

describe("toParkedLog", () => {
  it("reads the hex fields of a raw eth_getLogs entry", () => {
    expect(toParkedLog("wf", rawLog(), 5)).toMatchObject({
      key: `wf:${HASH.toLowerCase()}:${TX.toLowerCase()}:2`,
      blockNumber: 100,
      blockHash: HASH.toLowerCase(),
      parkedAt: 5,
    });
  });

  it("returns null when a position field is missing", () => {
    expect(toParkedLog("wf", rawLog({ blockHash: undefined }), 0)).toBeNull();
    expect(toParkedLog("wf", rawLog({ logIndex: undefined }), 0)).toBeNull();
  });
});

describe("MemoryParkedLogStore", () => {
  it("is idempotent per key and returns due entries oldest first", async () => {
    const store = new MemoryParkedLogStore();
    await store.add(1, parked("b", 101));
    await store.add(1, parked("a", 100));
    await store.add(1, parked("a", 100));
    await store.add(1, parked("c", 105));

    const due = await store.due(1, 101, 10);
    expect(due.map((entry) => entry.key)).toEqual(["a", "b"]);

    await store.remove(1, ["a"]);
    expect((await store.due(1, 200, 10)).map((entry) => entry.key)).toEqual([
      "b",
      "c",
    ]);
  });
});

describe("FallbackParkedLogStore", () => {
  function failing(): ParkedLogStore {
    return {
      add: vi.fn().mockRejectedValue(new Error("down")),
      due: vi.fn().mockRejectedValue(new Error("down")),
      remove: vi.fn().mockRejectedValue(new Error("down")),
    };
  }

  it("holds an entry in memory when the primary cannot store it", async () => {
    const onError = vi.fn();
    const store = new FallbackParkedLogStore(failing(), onError);
    await store.add(1, parked("a", 100));

    expect((await store.due(1, 100, 10)).map((entry) => entry.key)).toEqual([
      "a",
    ]);
    await store.remove(1, ["a"]);
    expect(await store.due(1, 100, 10)).toEqual([]);
    expect(onError).toHaveBeenCalledWith("add", expect.any(Error));
  });

  it("merges primary and memory entries without duplicates", async () => {
    const primary = new MemoryParkedLogStore();
    await primary.add(1, parked("a", 100));
    await primary.add(1, parked("b", 101));
    const store = new FallbackParkedLogStore(primary, vi.fn());

    expect((await store.due(1, 200, 10)).map((entry) => entry.key)).toEqual([
      "a",
      "b",
    ]);
  });
});
