import type { ethers } from "ethers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hashAtNonce,
  NONCE_SEARCH_WINDOW_BLOCKS,
  type NonceProofReads,
  nonceUseProof,
} from "@/lib/web3/nonce-use";

const FROM = "0x00000000000000000000000000000000000000aa";
const OURS = `0x${"0a".repeat(32)}`;
const OTHER = `0x${"0b".repeat(32)}`;
const NONCE = 7;
const HEAD = 1000;
const LAGGED = HEAD - 3;

function blockWith(hash?: string): ethers.Block {
  return {
    prefetchedTransactions: hash ? [{ from: FROM, nonce: NONCE, hash }] : [],
  } as unknown as ethers.Block;
}

/** A consistent chain: the count passes the nonce from block `usedAt`, which holds `by`. */
function chain(usedAt: number, by = OTHER) {
  const reads = {
    head: vi.fn(async () => HEAD),
    count: vi.fn(async (block: number) =>
      block >= usedAt ? NONCE + 1 : NONCE
    ),
    receipt: vi.fn(async () => null),
    transaction: vi.fn(async (): Promise<unknown> => null),
    block: vi.fn(async (block: number) =>
      blockWith(block === usedAt ? by : undefined)
    ),
  };
  const total = () =>
    reads.head.mock.calls.length +
    reads.count.mock.calls.length +
    reads.receipt.mock.calls.length +
    reads.transaction.mock.calls.length +
    reads.block.mock.calls.length;
  return { reads, total };
}

const far = () => Date.now() + 60_000;

afterEach(() => {
  vi.useRealTimers();
});

describe("nonceUseProof", () => {
  it("finds the block that used the nonce anywhere in the window, reading only it and at most 11 times", async () => {
    for (
      let usedAt = LAGGED - NONCE_SEARCH_WINDOW_BLOCKS + 1;
      usedAt <= LAGGED;
      usedAt += 1
    ) {
      const { reads, total } = chain(usedAt);
      expect(
        await nonceUseProof(reads as NonceProofReads, FROM, NONCE, OURS, far())
      ).toBe("conflict");
      expect(reads.block.mock.calls).toEqual([[usedAt]]);
      expect(total()).toBeLessThanOrEqual(11);
    }
  });

  it("reads our hash there as pending, and a use the lagged count does not see yet as pending", async () => {
    const ours = chain(LAGGED - 10, OURS);
    expect(
      await nonceUseProof(
        ours.reads as NonceProofReads,
        FROM,
        NONCE,
        OURS,
        far()
      )
    ).toBe("pending");
    const recent = chain(HEAD - 1);
    expect(
      await nonceUseProof(
        recent.reads as NonceProofReads,
        FROM,
        NONCE,
        OURS,
        far()
      )
    ).toBe("pending");
    expect(recent.reads.receipt).not.toHaveBeenCalled();
  });

  it("a use before the search window is a conflict only when the node knows no transaction with our hash", async () => {
    const gone = chain(LAGGED - NONCE_SEARCH_WINDOW_BLOCKS - 5);
    expect(
      await nonceUseProof(
        gone.reads as NonceProofReads,
        FROM,
        NONCE,
        OURS,
        far()
      )
    ).toBe("conflict");
    expect(gone.reads.transaction).toHaveBeenCalledWith(OURS);
    expect(gone.reads.block).not.toHaveBeenCalled();
    expect(gone.total()).toBeLessThanOrEqual(12);

    // Receipt missed (a node behind on receipts) while the transaction is found: pending.
    const known = chain(LAGGED - NONCE_SEARCH_WINDOW_BLOCKS - 5);
    known.reads.transaction.mockResolvedValue({ hash: OURS });
    expect(
      await nonceUseProof(
        known.reads as NonceProofReads,
        FROM,
        NONCE,
        OURS,
        far()
      )
    ).toBe("pending");
  });

  it("in the window, another hash in the first block past the nonce is a conflict even when the node still knows our transaction", async () => {
    const { reads } = chain(LAGGED - 10);
    reads.transaction.mockResolvedValue({ hash: OURS });
    expect(
      await nonceUseProof(reads as NonceProofReads, FROM, NONCE, OURS, far())
    ).toBe("conflict");
  });

  it("a block that cannot be read is pending, and a failed read is the caller's to handle", async () => {
    const missing = chain(LAGGED - 20);
    missing.reads.block.mockResolvedValue(null as unknown as ethers.Block);
    expect(
      await nonceUseProof(
        missing.reads as NonceProofReads,
        FROM,
        NONCE,
        OURS,
        far()
      )
    ).toBe("pending");

    const failing = chain(LAGGED - 20);
    failing.reads.count.mockRejectedValue(new Error("header not found"));
    await expect(
      nonceUseProof(failing.reads as NonceProofReads, FROM, NONCE, OURS, far())
    ).rejects.toThrow("header not found");
  });

  it("stops at its deadline inside the search: pending, and no read after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const deadline = Date.now() + 6000;
    const { reads, total } = chain(LAGGED - 20);
    // The third count (the first halving) answers after the deadline.
    const counted = reads.count.getMockImplementation();
    let calls = 0;
    reads.count.mockImplementation(async (block: number) => {
      calls += 1;
      if (calls === 3) {
        vi.setSystemTime(deadline + 1);
      }
      return (await counted?.(block)) ?? NONCE;
    });

    expect(
      await nonceUseProof(reads as NonceProofReads, FROM, NONCE, OURS, deadline)
    ).toBe("pending");
    expect(reads.count).toHaveBeenCalledTimes(3);
    expect(reads.block).not.toHaveBeenCalled();
    expect(total()).toBe(1 + 3 + 1);
  });
});

describe("hashAtNonce", () => {
  it("reads at most the window's blocks from the oldest one, however far the head is", async () => {
    const block = vi.fn(async () => null);
    const found = await hashAtNonce(
      { head: async () => 1e12, block },
      FROM,
      NONCE,
      100,
      far()
    );
    expect(found).toBeUndefined();
    expect(block).toHaveBeenCalledTimes(NONCE_SEARCH_WINDOW_BLOCKS + 1);
    expect(block.mock.calls.at(-1)).toEqual([100 + NONCE_SEARCH_WINDOW_BLOCKS]);
  });

  it("still finds a use near the oldest block", async () => {
    const block = vi.fn(async (number: number) =>
      blockWith(number === 102 ? OTHER : undefined)
    );
    expect(
      await hashAtNonce(
        { head: async () => 110, block },
        FROM,
        NONCE,
        100,
        far()
      )
    ).toBe(OTHER);
    expect(block).toHaveBeenCalledTimes(3);
  });

  it("reads no block once its deadline has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const deadline = Date.now() + 6000;
    const block = vi.fn(async (number: number) => {
      if (number === 103) {
        vi.setSystemTime(deadline + 1);
      }
      return null;
    });
    expect(
      await hashAtNonce(
        { head: async () => 1e12, block },
        FROM,
        NONCE,
        100,
        deadline
      )
    ).toBeUndefined();
    expect(block).toHaveBeenCalledTimes(4);
  });
});
