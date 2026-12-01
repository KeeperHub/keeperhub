/**
 * Per-sub-org per-day spend cap for /sign (Phase 37 fix-pack-2 R1).
 *
 * Threat model: the Phase 37 workflowSlug binding closed the "caller supplies
 * arbitrary payTo" path, but an attacker with a stolen HMAC secret can still
 * list their OWN workflow at $49.99 (below the $50 ask-tier threshold in
 * risk.ts), point the stolen HMAC at it, and auto-tier-sign repeatedly. /sign
 * has no route-level rate limit, so without a spend cap the attack's only
 * upper bound is the EIP-3009 validity window.
 *
 * This module bounds total daily drain per sub-org via the shared
 * reserve-and-release counter in lib/db/daily-spend-counter.ts:
 *
 *   1. /sign auto-tier calls reserveSpend() BEFORE the Turnkey round-trip.
 *   2. The counter increments atomically; if the post-increment total
 *      exceeds the cap the spend is rolled back and the route returns 429.
 *   3. If Turnkey fails after a successful reserve, the route calls
 *      rollbackSpend() against the day the reservation returned, so
 *      transient upstream errors don't burn quota and a failure across
 *      the UTC midnight boundary frees the right bucket.
 *
 * Cap: 200 USDC/day in micros, read through
 * lib/execute/spend-cap-defaults.ts with env override
 * AGENTIC_WALLET_DAILY_CAP_MICROS for ops to tune without a deploy.
 */
import {
  type DailySpendCounterSpec,
  releaseDailySpend,
  reserveDailySpend,
} from "@/lib/db/daily-spend-counter";
import { agenticWalletDailySpend } from "@/lib/db/schema";
import { getDefaultAgenticWalletDailyCapMicros } from "@/lib/execute/spend-cap-defaults";

export const DEFAULT_DAILY_CAP_MICROS: bigint = BigInt(200_000_000);

export function getDailyCapMicros(): bigint {
  return BigInt(getDefaultAgenticWalletDailyCapMicros());
}

const COUNTER: DailySpendCounterSpec = {
  table: agenticWalletDailySpend,
  keyColumn: agenticWalletDailySpend.subOrgId,
  dayColumn: agenticWalletDailySpend.dayUtc,
  spentColumn: agenticWalletDailySpend.spentMicros,
};

export type ReserveResult =
  | { ok: true; totalAfterMicros: bigint; capMicros: bigint; dayUtc: string }
  | {
      ok: false;
      totalBeforeMicros: bigint;
      capMicros: bigint;
      retryAfter: number;
      dayUtc: string;
    };

function secondsUntilNextUtcMidnight(): number {
  const now = new Date();
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1
  );
  return Math.max(1, Math.ceil((nextMidnight - now.getTime()) / 1000));
}

/**
 * Atomically add `amountMicros` to the sub-org's daily spent total. If the
 * resulting total exceeds the cap, roll back the increment and return
 * ok=false with retryAfter seconds until UTC midnight.
 */
export async function reserveSpend(
  subOrgId: string,
  amountMicros: bigint
): Promise<ReserveResult> {
  const cap = getDailyCapMicros();
  const reservation = await reserveDailySpend(
    COUNTER,
    subOrgId,
    amountMicros,
    cap
  );
  if (!reservation.ok) {
    return {
      ok: false,
      totalBeforeMicros: reservation.totalBefore,
      capMicros: cap,
      retryAfter: secondsUntilNextUtcMidnight(),
      dayUtc: reservation.dayUtc,
    };
  }
  return {
    ok: true,
    totalAfterMicros: reservation.totalAfter,
    capMicros: cap,
    dayUtc: reservation.dayUtc,
  };
}

/**
 * Decrement the sub-org's daily spent total by `amountMicros`. Called from
 * /sign after a Turnkey failure so a transient upstream error doesn't burn
 * the caller's quota. Pass the reservation's dayUtc so a failure across
 * the UTC midnight boundary frees the bucket the reservation counted
 * against; without one, today's bucket is used.
 */
export async function rollbackSpend(
  subOrgId: string,
  amountMicros: bigint,
  dayUtc?: string
): Promise<void> {
  await releaseDailySpend(
    COUNTER,
    subOrgId,
    amountMicros,
    dayUtc ?? new Date().toISOString().slice(0, 10)
  );
}
