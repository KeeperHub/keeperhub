/**
 * Per-organization per-day spend cap for the web3 Paid Request (x402) step.
 *
 * Threat model: the step's per-payment bounds (the step's max price and the
 * 100 USDC per-payment ceiling) say nothing about time. A copied or
 * scheduled step whose expectedPayTo the author typed can pay just under
 * the ceiling on every run, indefinitely, and the listed-workflow guard
 * never sees copies. This counter bounds the total daily drain per
 * organization at MAX_DAILY_SPEND_USDC_RAW (100 USDC, deliberately equal to
 * the per-payment ceiling: no organization can pay more in a day than the
 * most a single payment may move).
 *
 * Reserve-and-release pattern, mirroring lib/agentic-wallet/daily-spend.ts:
 *
 *   1. The step calls reservePaidRequestSpend() with the checked quote's
 *      amount BEFORE anything is signed.
 *   2. The UPSERT increments atomically; if the post-increment total
 *      exceeds the cap the increment is rolled back and the step refuses.
 *   3. A run that ends without a signed payment (signing failure) calls
 *      releasePaidRequestSpend() so it does not burn the org's quota.
 *   4. Once the authorization is signed the reservation is final: the
 *      seller may settle it even when the paid request then fails, so the
 *      spend stays counted.
 *
 * UTC day boundary, evaluated server-side so the bucket key is identical
 * across replicas.
 *
 * Failure mode: if the UPSERT succeeds but the compensating rollback UPDATE
 * fails (e.g. DB connection dropped between statements), the counter is
 * left slightly over the actual spend. This is conservative: the org sees a
 * spurious refusal until the bucket rolls, never a silent over-cap payment.
 */
import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { paidRequestDailySpend } from "@/lib/db/schema";
import { MAX_DAILY_SPEND_USDC_RAW } from "@/lib/payments/x402/buyer";

export type PaidRequestReserveResult =
  | { ok: true; totalAfterRaw: bigint }
  | { ok: false; totalBeforeRaw: bigint };

/**
 * Atomically add `amountRaw` (rail raw units) to the organization's daily
 * spent total. If the resulting total exceeds the daily cap, roll back the
 * increment and return ok=false with the total as it stood before.
 */
export async function reservePaidRequestSpend(
  organizationId: string,
  amountRaw: bigint
): Promise<PaidRequestReserveResult> {
  if (amountRaw <= BigInt(0)) {
    return { ok: true, totalAfterRaw: BigInt(0) };
  }
  const amountStr = amountRaw.toString();

  const rows = await db.execute<{ spent_raw: string }>(sql`
    INSERT INTO ${paidRequestDailySpend} (organization_id, day_utc, spent_raw)
    VALUES (
      ${organizationId},
      (now() AT TIME ZONE 'UTC')::date,
      CAST(${amountStr} AS bigint)
    )
    ON CONFLICT (organization_id, day_utc)
    DO UPDATE SET spent_raw =
      ${paidRequestDailySpend.spentRaw} + CAST(${amountStr} AS bigint)
    RETURNING spent_raw
  `);
  const totalAfter = BigInt(rows[0]?.spent_raw ?? "0");

  if (totalAfter > MAX_DAILY_SPEND_USDC_RAW) {
    await db.execute(sql`
      UPDATE ${paidRequestDailySpend}
      SET spent_raw = GREATEST(
        CAST(0 AS bigint),
        ${paidRequestDailySpend.spentRaw} - CAST(${amountStr} AS bigint)
      )
      WHERE organization_id = ${organizationId}
        AND day_utc = (now() AT TIME ZONE 'UTC')::date
    `);
    return { ok: false, totalBeforeRaw: totalAfter - amountRaw };
  }
  return { ok: true, totalAfterRaw: totalAfter };
}

/**
 * Decrement the organization's daily spent total by `amountRaw`. Called by
 * the step when a run that reserved ends without a signed payment.
 *
 * GREATEST(0, ...) guards against a race where two releases for the same
 * reservation execute and the counter would otherwise go negative.
 */
export async function releasePaidRequestSpend(
  organizationId: string,
  amountRaw: bigint
): Promise<void> {
  if (amountRaw <= BigInt(0)) {
    return;
  }
  const amountStr = amountRaw.toString();
  await db.execute(sql`
    UPDATE ${paidRequestDailySpend}
    SET spent_raw = GREATEST(
      CAST(0 AS bigint),
      ${paidRequestDailySpend.spentRaw} - CAST(${amountStr} AS bigint)
    )
    WHERE organization_id = ${organizationId}
      AND day_utc = (now() AT TIME ZONE 'UTC')::date
  `);
}
