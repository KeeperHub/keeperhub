import "server-only";

import type { RpcProviderManager } from "@/lib/rpc/providers";
import { sleep } from "@/lib/sleep";

// Confirming a pre-sign refusal: an RPC a block behind may not yet see a
// previous step's send, so a refusal is read again on a block made after
// the check began. Every wait here is bounded and ends in going ahead.

/** How long a refusal waits for a block made after the check began. */
const NEWER_BLOCK_WAIT_MS = 20_000;
const NEWER_BLOCK_POLL_MS = 1000;
/** How long one check read may take before it counts as unread. */
const READ_MS = 10_000;
/** A whole check, every read and wait included, ends within this. */
const CHECK_BUDGET_MS = 30_000;
/** Time kept back from the wait for the read that confirms on the block. */
const CONFIRM_READ_MS = 3000;
/** Chain and server clocks may differ by this much. */
const CLOCK_SKEW_SECONDS = 1;
/** A stamp above this is in milliseconds, which the rule cannot use. */
const MAX_SECONDS_STAMP = 100_000_000_000;

/** When a check starting now must be done. */
export function checkDeadline(): number {
  return Date.now() + CHECK_BUDGET_MS;
}

/**
 * `work`'s answer, or null when it fails, takes over 10 s or is still out at
 * `deadline`. Unlike the bundles' beforeDeadline, late is not an error.
 */
export async function readWithin<T>(
  work: Promise<T>,
  deadline: number
): Promise<T | null> {
  // A read still out at the bound runs on, uncancelled; its rejection is dropped.
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(
      () => resolve(null),
      Math.max(0, Math.min(READ_MS, deadline - Date.now()))
    );
  });
  try {
    return await Promise.race([work, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** A bigint read, or null when it fails or answers something else. */
export async function readWei(
  read: () => Promise<unknown>
): Promise<bigint | null> {
  try {
    const value = await read();
    return typeof value === "bigint" ? value : null;
  } catch {
    return null;
  }
}

async function latestHead(
  rpcManager: RpcProviderManager
): Promise<{ number: number; timestamp: number } | null> {
  const block = await rpcManager.executeWithFailover(
    (p) => p.getBlock("latest"),
    "preflight"
  );
  return block ? { number: block.number, timestamp: block.timestamp } : null;
}

/**
 * A block stamped in a later second than `sinceMs` plus the clock
 * leeway: with clocks within that leeway, it follows every send mined before
 * `sinceMs`, however far behind the RPC was. Null when none comes in time.
 */
export async function blockMadeAfter(
  rpcManager: RpcProviderManager,
  sinceMs: number,
  deadline: number
): Promise<number | null> {
  const after = Math.floor(sinceMs / 1000) + CLOCK_SKEW_SECONDS;
  const waitEnd = Math.min(
    Date.now() + NEWER_BLOCK_WAIT_MS,
    deadline - CONFIRM_READ_MS
  );
  while (Date.now() < waitEnd) {
    const head = await readWithin(latestHead(rpcManager), waitEnd);
    // An unreadable head ends the wait: no lock is held through a broken RPC.
    if (head === null || head.timestamp >= MAX_SECONDS_STAMP) {
      return null;
    }
    if (head.timestamp > after) {
      return head.number;
    }
    await sleep(
      Math.max(0, Math.min(NEWER_BLOCK_POLL_MS, waitEnd - Date.now()))
    );
  }
  return null;
}
