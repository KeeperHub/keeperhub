/**
 * Per-organization per-day spend cap for the web3 Paid Request (x402) step.
 *
 * Threat model: the step's per-payment bounds (the step's max price and
 * the 100 USDC per-payment ceiling) say nothing about time. A copied or
 * scheduled step whose expectedPayTo the author typed can pay just under
 * the ceiling on every run, indefinitely, and the listed-workflow guard
 * never sees copies. This counter bounds the total daily drain per
 * organization at the Paid Request daily cap (100 USDC, deliberately
 * equal to the per-payment ceiling: no organization can pay more in a
 * day than the most a single payment may move).
 *
 * The counting itself is the shared reserve-and-release helper in
 * lib/db/daily-spend-counter.ts, also behind the agentic-wallet /sign
 * cap:
 *
 *   1. The step calls reservePaidRequestSpend() with the checked quote's
 *      amount BEFORE anything is signed.
 *   2. The reservation becomes final once the authorization is signed
 *      (the seller may settle it even when the paid request then fails).
 *   3. A run that ends without a signed payment (signing failure) calls
 *      releasePaidRequestSpend() with the day the reservation returned,
 *      so it frees the bucket it reserved against even across the UTC
 *      midnight boundary and does not burn the org's quota.
 *
 * The cap figure is read through lib/execute/spend-cap-defaults.ts
 * (env override PAID_REQUEST_DAILY_CAP_RAW), so retuning it is a values
 * edit rather than a deploy.
 */
import "server-only";

import {
  type DailySpendCounterSpec,
  releaseDailySpend,
  reserveDailySpend,
} from "@/lib/db/daily-spend-counter";
import { paidRequestDailySpend } from "@/lib/db/schema";
import { getDefaultPaidRequestDailyCapRaw } from "@/lib/execute/spend-cap-defaults";

const COUNTER: DailySpendCounterSpec = {
  table: paidRequestDailySpend,
  keyColumn: paidRequestDailySpend.organizationId,
  dayColumn: paidRequestDailySpend.dayUtc,
  spentColumn: paidRequestDailySpend.spentRaw,
};

/** The per-organization daily cap for Paid Request payments, in USDC raw
 * units at the Base rail's asset decimals. */
export function getPaidRequestDailyCapRaw(): bigint {
  return BigInt(getDefaultPaidRequestDailyCapRaw());
}

export type PaidRequestReserveResult =
  | { ok: true; totalAfterRaw: bigint; dayUtc: string }
  | { ok: false; totalBeforeRaw: bigint; dayUtc: string };

/**
 * Atomically add `amountRaw` (rail raw units) to the organization's daily
 * spent total. If the resulting total exceeds the daily cap, the counter
 * rolls the increment back and this returns ok=false with the total as
 * it stood before, plus the day the attempt counted against.
 */
export async function reservePaidRequestSpend(
  organizationId: string,
  amountRaw: bigint
): Promise<PaidRequestReserveResult> {
  const reservation = await reserveDailySpend(
    COUNTER,
    organizationId,
    amountRaw,
    getPaidRequestDailyCapRaw()
  );
  if (!reservation.ok) {
    return {
      ok: false,
      totalBeforeRaw: reservation.totalBefore,
      dayUtc: reservation.dayUtc,
    };
  }
  return {
    ok: true,
    totalAfterRaw: reservation.totalAfter,
    dayUtc: reservation.dayUtc,
  };
}

/**
 * Decrement the organization's daily spent total by `amountRaw`, against
 * the day the reservation returned. Called by the step when a run that
 * reserved ends without a signed payment.
 */
export async function releasePaidRequestSpend(
  organizationId: string,
  amountRaw: bigint,
  dayUtc: string
): Promise<void> {
  await releaseDailySpend(COUNTER, organizationId, amountRaw, dayUtc);
}
