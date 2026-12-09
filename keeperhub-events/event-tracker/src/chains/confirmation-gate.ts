import type { ethers } from "ethers";

/**
 * How deep a matched log's block must be before its handler runs: a block
 * count past the head, or the chain's finalized height. 0 runs the handler
 * as soon as the log is fetched.
 */
export type Confirmations = number | "finalized";

/** Largest block count a trigger may wait for. */
export const MAX_CONFIRMATIONS = 64;

/** Depth used for "finalized" on a node that rejects the finalized tag. */
export const FINALIZED_FALLBACK_DEPTH = 64;

/** How often the finalized height is re-read per chain. */
export const FINALIZED_POLL_INTERVAL_MS = 12_000;

/**
 * A parked log whose subscriber is gone (workflow disabled or deleted, or a
 * restart before its listener came back) is dropped after this long.
 */
export const PARKED_ORPHAN_TTL_MS = 60 * 60 * 1000;

/** Most parked logs read per release pass. */
export const RELEASE_BATCH_LIMIT = 1_000;

const DIGITS = /^\d+$/;

export interface ParkedLog {
  /** Unique per subscriber, block hash, transaction and log index. */
  key: string;
  subscriberId: string;
  blockNumber: number;
  blockHash: string;
  /** Raw `eth_getLogs` entry, delivered to the handler unchanged. */
  log: ethers.Log;
  parkedAt: number;
}

export interface ParkedLogStore {
  /** Idempotent on `entry.key`. */
  add(chainId: number, entry: ParkedLog): Promise<void>;
  /** Parked logs at or below `upToBlock`, oldest first. */
  due(chainId: number, upToBlock: number, limit: number): Promise<ParkedLog[]>;
  remove(chainId: number, keys: string[]): Promise<void>;
}

/** Accepts a number, an integer string or "finalized"; null for anything else. */
export function parseConfirmations(raw: unknown): Confirmations | null {
  if (raw === undefined || raw === null || raw === "") {
    return 0;
  }
  if (raw === "finalized") {
    return "finalized";
  }
  let value = Number.NaN;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string" && DIGITS.test(raw.trim())) {
    value = Number(raw.trim());
  }
  if (!Number.isInteger(value) || value < 0 || value > MAX_CONFIRMATIONS) {
    return null;
  }
  return value;
}

/** Failed finalized reads, with no success yet, before the fallback depth applies. */
export const FINALIZED_FAILURES_BEFORE_FALLBACK = 5;

/**
 * Whether a log in `blockNumber` may be released. With N confirmations the
 * head must be N blocks past it. With "finalized" the block must be at or
 * below `finalizedThreshold`; null means not known yet, so nothing is due.
 */
export function isDue(
  blockNumber: number,
  confirmations: Confirmations,
  head: number,
  finalizedThreshold: number | null,
): boolean {
  if (confirmations === "finalized") {
    return finalizedThreshold !== null && blockNumber <= finalizedThreshold;
  }
  return head - blockNumber >= confirmations;
}

/**
 * The height "finalized" releases up to: the node's finalized block, or a
 * fixed depth below the head once the node has failed to report one
 * `FINALIZED_FAILURES_BEFORE_FALLBACK` times without ever succeeding.
 */
export function finalizedThreshold(
  finalizedHeight: number | null,
  failuresWithoutSuccess: number,
  head: number,
): number | null {
  if (finalizedHeight !== null) {
    return finalizedHeight;
  }
  if (failuresWithoutSuccess >= FINALIZED_FAILURES_BEFORE_FALLBACK) {
    return head - FINALIZED_FALLBACK_DEPTH;
  }
  return null;
}

function readHexOrNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Build the parked entry for a raw `eth_getLogs` log, or null when the log
 * lacks the block or position fields the hash check and the key need.
 */
export function toParkedLog(
  subscriberId: string,
  log: ethers.Log,
  now: number,
): ParkedLog | null {
  const raw = log as unknown as Record<string, unknown>;
  const blockNumber = readHexOrNumber(raw.blockNumber);
  const logIndex = readHexOrNumber(raw.logIndex ?? raw.index);
  const blockHash = typeof raw.blockHash === "string" ? raw.blockHash : null;
  const txHash =
    typeof raw.transactionHash === "string" ? raw.transactionHash : null;
  if (blockNumber === null || logIndex === null || !blockHash || !txHash) {
    return null;
  }
  return {
    key: `${subscriberId}:${blockHash.toLowerCase()}:${txHash.toLowerCase()}:${logIndex}`,
    subscriberId,
    blockNumber,
    blockHash: blockHash.toLowerCase(),
    log,
    parkedAt: now,
  };
}

/**
 * Uses `primary` and falls back to memory when it fails, so an unreachable
 * Redis costs restart durability rather than the log itself.
 */
export class FallbackParkedLogStore implements ParkedLogStore {
  private readonly memory = new MemoryParkedLogStore();

  constructor(
    private readonly primary: ParkedLogStore,
    private readonly onError: (op: string, err: unknown) => void,
  ) {}

  async add(chainId: number, entry: ParkedLog): Promise<void> {
    try {
      await this.primary.add(chainId, entry);
    } catch (err) {
      this.onError("add", err);
      await this.memory.add(chainId, entry);
    }
  }

  async due(
    chainId: number,
    upToBlock: number,
    limit: number,
  ): Promise<ParkedLog[]> {
    const local = await this.memory.due(chainId, upToBlock, limit);
    let stored: ParkedLog[] = [];
    try {
      stored = await this.primary.due(chainId, upToBlock, limit);
    } catch (err) {
      this.onError("due", err);
    }
    const seen = new Set(local.map((entry) => entry.key));
    return [...local, ...stored.filter((entry) => !seen.has(entry.key))]
      .sort((a, b) => a.blockNumber - b.blockNumber)
      .slice(0, limit);
  }

  async remove(chainId: number, keys: string[]): Promise<void> {
    await this.memory.remove(chainId, keys);
    try {
      await this.primary.remove(chainId, keys);
    } catch (err) {
      this.onError("remove", err);
    }
  }
}

export class MemoryParkedLogStore implements ParkedLogStore {
  private readonly chains = new Map<number, Map<string, ParkedLog>>();

  add(chainId: number, entry: ParkedLog): Promise<void> {
    let chain = this.chains.get(chainId);
    if (!chain) {
      chain = new Map();
      this.chains.set(chainId, chain);
    }
    if (!chain.has(entry.key)) {
      chain.set(entry.key, entry);
    }
    return Promise.resolve();
  }

  due(chainId: number, upToBlock: number, limit: number): Promise<ParkedLog[]> {
    const chain = this.chains.get(chainId);
    if (!chain) {
      return Promise.resolve([]);
    }
    const entries = [...chain.values()]
      .filter((entry) => entry.blockNumber <= upToBlock)
      .sort((a, b) => a.blockNumber - b.blockNumber)
      .slice(0, limit);
    return Promise.resolve(entries);
  }

  remove(chainId: number, keys: string[]): Promise<void> {
    const chain = this.chains.get(chainId);
    if (chain) {
      for (const key of keys) {
        chain.delete(key);
      }
    }
    return Promise.resolve();
  }
}
