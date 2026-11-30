/**
 * Runs waiting for one wallet's nonce lock on one chain behind a bundle step, as wallet_locks rows keyed
 * `<wallet>#wait#<execution>#<id>` (locked_at: arrival, expires_at: a renewed lease). The earliest live waiter goes first.
 * Every waiter query carries WAITER_ROWS, the predicate of the partial index idx_wallet_locks_waiters, so it reads
 * only waiter rows whatever the table's size or collation.
 */
import { randomUUID } from "node:crypto";
import {
  and,
  eq,
  gt,
  isNotNull,
  isNull,
  like,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { db } from "@/lib/db";
import { workflowExecutions } from "@/lib/db/schema";
import { walletLocks } from "@/lib/db/schema-extensions";
import { logWarn } from "@/lib/logging";

export const WALLET_LOCK_MAX_WAITERS_ENV = "WALLET_LOCK_MAX_WAITERS";

/** Most runs that may wait behind a bundle for one wallet on one chain when the env is unset. */
export const DEFAULT_WALLET_LOCK_MAX_WAITERS = 3;

// A waiter row lapses this long after its last renewal, so a crashed waiter holds the queue only briefly.
export const WAITER_TTL_MS = 30_000;

/** How often a waiting run renews its row. */
export const WAITER_RENEW_MS = 10_000;

const WAIT_MARK = "#wait#";

// The partial index's predicate (WAIT_MARK), as literal SQL: a bound parameter would not match it.
const waiterRows = sql`${walletLocks.walletAddress} LIKE '%#wait#%'`;

/** The waiter limit from the env: a whole number of 0 or more, else the default. */
export function walletLockMaxWaiters(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env[WALLET_LOCK_MAX_WAITERS_ENV]?.trim();
  if (!raw) {
    return DEFAULT_WALLET_LOCK_MAX_WAITERS;
  }
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0
    ? value
    : DEFAULT_WALLET_LOCK_MAX_WAITERS;
}

/** A run's place in a wallet's queue. */
export type Waiter = {
  key: string;
  walletAddress: string;
  chainId: number;
  renewedAt: number;
};

/** The waiter keys of this wallet, as a LIKE pattern (hex addresses hold no wildcard, escaped anyway). */
function waitPattern(walletAddress: string): string {
  const escaped = walletAddress.replace(/[\\%_]/g, (char) => `\\${char}`);
  return `${escaped}${WAIT_MARK}%`;
}

/** Whether a wallet_locks key is a waiter row rather than a lock. */
export function isWaiterKey(walletAddress: string): boolean {
  return walletAddress.includes(WAIT_MARK);
}

function liveWaiters(walletAddress: string, chainId: number): SQL | undefined {
  return and(
    waiterRows,
    like(walletLocks.walletAddress, waitPattern(walletAddress)),
    eq(walletLocks.chainId, chainId),
    gt(walletLocks.expiresAt, sql`NOW()`),
    sql`${walletLocks.lockedBy} IS NOT NULL`
  );
}

/**
 * True while no live waiter is ahead of `waiter` (or, with none, while nobody
 * waits at all): the lock take is fenced on it, so an arrival never jumps the queue.
 * A waiter whose own row lapsed or is gone is behind every live one.
 */
export function firstInLine(
  walletAddress: string,
  chainId: number,
  waiter?: Waiter
): SQL {
  const pattern = waitPattern(walletAddress);
  const ahead = waiter
    ? sql`AND queued.wallet_address <> ${waiter.key}
      AND (NOT EXISTS (SELECT 1 FROM wallet_locks mine
          WHERE mine.wallet_address = ${waiter.key} AND mine.chain_id = ${chainId}
            AND mine.locked_by IS NOT NULL AND mine.expires_at > NOW())
        OR (queued.locked_at, queued.wallet_address) < (SELECT mine.locked_at, mine.wallet_address FROM wallet_locks mine
          WHERE mine.wallet_address = ${waiter.key} AND mine.chain_id = ${chainId}))`
    : sql``;
  return sql`NOT EXISTS (SELECT 1 FROM wallet_locks queued
    WHERE queued.wallet_address LIKE '%#wait#%'
      AND queued.wallet_address LIKE ${pattern}
      AND queued.chain_id = ${chainId}
      AND queued.locked_by IS NOT NULL
      AND queued.expires_at > NOW()
      ${ahead})`;
}

/**
 * Join the wallet's queue, or "full" at the limit of live waiters, or "workflow-waiting" when a run of the
 * same workflow already waits (one keeper cannot take every place); serialized per wallet and chain so the
 * limits hold under races, and lapsed waiter rows are cleared first.
 */
export async function joinWaitQueue(
  walletAddress: string,
  chainId: number,
  executionId: string,
  maxWaiters: number = walletLockMaxWaiters()
): Promise<Waiter | "full" | "workflow-waiting"> {
  const key = `${walletAddress}${WAIT_MARK}${executionId}#${randomUUID()}`;
  return await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`wallet-lock-queue:${walletAddress}:${chainId}`}, 0))`
    );
    await tx
      .delete(walletLocks)
      .where(
        and(
          waiterRows,
          like(walletLocks.walletAddress, waitPattern(walletAddress)),
          eq(walletLocks.chainId, chainId),
          or(
            isNull(walletLocks.lockedBy),
            lt(walletLocks.expiresAt, sql`NOW()`)
          )
        )
      );
    // Another run of this workflow (not this run's other branch); a direct execution has no workflow.
    const workflowId = sql`(SELECT ${workflowExecutions.workflowId} FROM ${workflowExecutions} WHERE ${workflowExecutions.id} = ${executionId})`;
    const [row] = await tx
      .select({
        count: sql<number>`count(*)::int`,
        sameWorkflow: sql<number>`count(*) FILTER (WHERE ${workflowExecutions.workflowId} = ${workflowId} AND ${walletLocks.lockedBy} <> ${executionId})::int`,
      })
      .from(walletLocks)
      .leftJoin(
        workflowExecutions,
        eq(workflowExecutions.id, walletLocks.lockedBy)
      )
      .where(liveWaiters(walletAddress, chainId));
    if ((row?.count ?? 0) >= maxWaiters) {
      return "full" as const;
    }
    if ((row?.sameWorkflow ?? 0) > 0) {
      return "workflow-waiting" as const;
    }
    // clock_timestamp, not NOW(): the arrival is when the row is written, not when the transaction began.
    await tx.insert(walletLocks).values({
      walletAddress: key,
      chainId,
      lockedBy: executionId,
      lockedAt: sql`clock_timestamp()`,
      expiresAt: sql`clock_timestamp() + ${WAITER_TTL_MS} * interval '1 millisecond'`,
    });
    return { key, walletAddress, chainId, renewedAt: Date.now() };
  });
}

/**
 * Renew the waiter's lease once WAITER_RENEW_MS has passed. False when its row lapsed or is gone (the caller
 * joins again, at the back); a failed renewal only logs and keeps the place.
 */
export async function renewWaiter(waiter: Waiter): Promise<boolean> {
  if (Date.now() - waiter.renewedAt < WAITER_RENEW_MS) {
    return true;
  }
  try {
    const renewed = await db
      .update(walletLocks)
      .set({
        expiresAt: sql`NOW() + ${WAITER_TTL_MS} * interval '1 millisecond'`,
      })
      .where(
        and(
          eq(walletLocks.walletAddress, waiter.key),
          eq(walletLocks.chainId, waiter.chainId),
          isNotNull(walletLocks.lockedBy),
          gt(walletLocks.expiresAt, sql`NOW()`)
        )
      )
      .returning({ key: walletLocks.walletAddress });
    if (renewed.length === 0) {
      // Lapsed: its stale row goes now, not at the next join.
      await leaveWaitQueue(waiter);
      return false;
    }
    waiter.renewedAt = Date.now();
  } catch (error) {
    logWarn("[NonceManager] Could not renew a lock waiter", {
      chain_id: String(waiter.chainId),
      error: error instanceof Error ? error.name : "unknown",
    });
  }
  return true;
}

/** Leave the queue; a failed delete only logs, as the row lapses within WAITER_TTL_MS. */
export async function leaveWaitQueue(waiter: Waiter): Promise<void> {
  try {
    await db
      .delete(walletLocks)
      .where(
        and(
          eq(walletLocks.walletAddress, waiter.key),
          eq(walletLocks.chainId, waiter.chainId)
        )
      );
  } catch (error) {
    logWarn("[NonceManager] Could not remove a lock waiter", {
      chain_id: String(waiter.chainId),
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}

/** Delete waiter rows whose lease lapsed (crashed waiters), on every wallet; the reaper runs it. */
export async function clearLapsedWaiters(): Promise<number> {
  const cleared = await db
    .delete(walletLocks)
    .where(
      and(
        waiterRows,
        or(isNull(walletLocks.lockedBy), lt(walletLocks.expiresAt, sql`NOW()`))
      )
    )
    .returning({ key: walletLocks.walletAddress });
  return cleared.length;
}
