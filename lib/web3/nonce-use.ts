import type { ethers } from "ethers";

// A load-balanced URL's nodes can be a block or two apart.
export const NONCE_LAG_BLOCKS = 3;

// Blocks a nonce search reads at most: a use further back is never looked for block by block.
export const NONCE_SEARCH_WINDOW_BLOCKS = 64;

/**
 * The wallet's mined count a few blocks behind the head: any node that then
 * answers a receipt read holds the block where that nonce was used.
 */
export async function laggedMinedCount(
  provider: ethers.Provider,
  address: string
): Promise<number> {
  const head = await provider.getBlockNumber();
  return await provider.getTransactionCount(
    address,
    Math.max(0, head - NONCE_LAG_BLOCKS)
  );
}

/** Block reads for a nonce scan: the head, and a block with its transactions (null when the node lacks it). */
export type BlockReads = {
  head: () => Promise<number>;
  block: (block: number) => Promise<ethers.Block | null>;
};

/** A nonce read that stopped at its deadline: no further read is made. */
class NonceReadDeadlineError extends Error {
  override readonly name = "NonceReadDeadlineError" as const;
}

// Each read starts only before the deadline, so nothing keeps reading once the caller gave up.
function readBefore(deadline: number) {
  return async <T>(read: () => Promise<T>): Promise<T> => {
    if (Date.now() >= deadline) {
      throw new NonceReadDeadlineError("Deadline passed");
    }
    return await read();
  };
}

export function usedAt(
  block: ethers.Block | null,
  sender: string,
  nonce: number
): string | undefined {
  return block?.prefetchedTransactions
    .find((tx) => tx.from.toLowerCase() === sender && tx.nonce === nonce)
    ?.hash.toLowerCase();
}

/**
 * The hash mined from `from` at `nonce`, read block by block from `oldestBlock`
 * (it is usually near there), at most NONCE_SEARCH_WINDOW_BLOCKS blocks and only
 * before `deadline` (epoch ms); a block the node lacks is skipped.
 */
export async function hashAtNonce(
  reads: BlockReads,
  from: string,
  nonce: number,
  oldestBlock: number,
  deadline: number
): Promise<string | undefined> {
  const sender = from.toLowerCase();
  const read = readBefore(deadline);
  try {
    const head = await read(reads.head);
    const last = Math.min(head, oldestBlock + NONCE_SEARCH_WINDOW_BLOCKS);
    for (let block = oldestBlock; block <= last; block += 1) {
      const used = usedAt(await read(() => reads.block(block)), sender, nonce);
      if (used) {
        return used;
      }
    }
  } catch (error) {
    if (!(error instanceof NonceReadDeadlineError)) {
      throw error;
    }
  }
  return;
}

/** The first block whose count passes `nonce`, given count(low) <= nonce < count(high): halves down to it. */
export async function firstBlockPast(
  count: (block: number) => Promise<number>,
  nonce: number,
  range: { low: number; high: number }
): Promise<number> {
  let { low, high } = range;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if ((await count(mid)) > nonce) {
      high = mid;
    } else {
      low = mid;
    }
  }
  return high;
}

/** The reads of a nonce conflict proof, all from one provider. */
export type NonceProofReads = BlockReads & {
  count: (block: number) => Promise<number>;
  receipt: (hash: string) => Promise<unknown>;
  transaction: (hash: string) => Promise<unknown>;
};

/**
 * "conflict" only on proof that another transaction used `nonce`: the lagged
 * count (head - 3) passed it, our receipt is not found, and either the count
 * passed it before the search window and the node knows no transaction with our
 * hash, or the first block whose count passes it holds another hash from `from`
 * at `nonce`. Anything else, an unreadable block or a passed `deadline`
 * included, is "pending". At most 12 reads.
 */
export async function nonceUseProof(
  reads: NonceProofReads,
  from: string,
  nonce: number,
  ourHash: string,
  deadline: number
): Promise<"conflict" | "pending"> {
  const read = readBefore(deadline);
  try {
    const lagged = Math.max(0, (await read(reads.head)) - NONCE_LAG_BLOCKS);
    if ((await read(() => reads.count(lagged))) <= nonce) {
      return "pending";
    }
    if (await read(() => reads.receipt(ourHash))) {
      return "pending";
    }
    const low = Math.max(0, lagged - NONCE_SEARCH_WINDOW_BLOCKS);
    if ((await read(() => reads.count(low))) > nonce) {
      // No block to read here: a node that still knows our transaction may only have missed its receipt.
      return (await read(() => reads.transaction(ourHash)))
        ? "pending"
        : "conflict";
    }
    const first = await firstBlockPast(
      (block) => read(() => reads.count(block)),
      nonce,
      { low, high: lagged }
    );
    const used = usedAt(
      await read(() => reads.block(first)),
      from.toLowerCase(),
      nonce
    );
    return used !== undefined && used !== ourHash.toLowerCase()
      ? "conflict"
      : "pending";
  } catch (error) {
    if (error instanceof NonceReadDeadlineError) {
      return "pending";
    }
    throw error;
  }
}
