/**
 * Shared per-key per-day spend counter: one reserve-and-release helper
 * behind both daily caps in the codebase, the agentic-wallet /sign cap
 * (lib/agentic-wallet/daily-spend.ts) and the Paid Request step cap
 * (lib/payments/x402/daily-cap.ts). The two callers used to carry near
 * line-for-line copies of this SQL; they now differ only in the table
 * they point at and the cap they pass in.
 *
 * Pattern:
 *
 *   1. reserveDailySpend() atomically UPSERTs the amount into today's
 *      (UTC) bucket. If the post-increment total exceeds the cap, the
 *      increment is rolled back against the SAME bucket and ok=false
 *      comes back with the total as it stood before.
 *   2. A caller whose operation then fails releases the reservation with
 *      releaseDailySpend(), passing the day the reservation returned:
 *      a run that reserves at 23:59:59 UTC and fails at 00:00:02 must
 *      free the day it reserved against, not the new day.
 *
 * The bucket day is evaluated server-side (`now() AT TIME ZONE 'UTC'`)
 * so the key is identical across replicas, and is read back from the
 * UPSERT's RETURNING clause so reserve, rollback and release all agree
 * on it even across a midnight boundary.
 *
 * Failure mode: if the UPSERT succeeds but the compensating rollback
 * UPDATE fails (e.g. the DB connection drops between statements), the
 * counter is left slightly over the actual spend. This is conservative:
 * the caller sees a spurious refusal until the bucket rolls, never a
 * silent over-cap payment.
 */
import { type Column, sql, type Table } from "drizzle-orm";
import { db } from "@/lib/db";

/**
 * The counter table a caller counts against: its drizzle table plus the
 * key, day and spent columns. Both counter tables share this shape
 * (composite PK of key + day_utc, a bigint spent column).
 */
export type DailySpendCounterSpec = {
  table: Table;
  keyColumn: Column;
  dayColumn: Column;
  spentColumn: Column;
};

export type DailySpendReservation =
  | { ok: true; totalAfter: bigint; dayUtc: string }
  | { ok: false; totalBefore: bigint; dayUtc: string };

function dayString(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

/**
 * Atomically add `amount` to the key's daily spent total, refusing (and
 * rolling the increment back) when the result would exceed `cap`.
 * Amounts at or below zero are a no-op success, matching the callers'
 * historical behaviour; the returned day is then today per the DB clock.
 */
export async function reserveDailySpend(
  spec: DailySpendCounterSpec,
  key: string,
  amount: bigint,
  cap: bigint
): Promise<DailySpendReservation> {
  const keyId = sql.identifier(spec.keyColumn.name);
  const dayId = sql.identifier(spec.dayColumn.name);
  const spentId = sql.identifier(spec.spentColumn.name);
  if (amount <= BigInt(0)) {
    // No-op: nothing is counted, and a release of a non-positive amount
    // is likewise a no-op, so the day returned here is never used to
    // address a bucket.
    return {
      ok: true,
      totalAfter: BigInt(0),
      dayUtc: new Date().toISOString().slice(0, 10),
    };
  }
  const amountStr = amount.toString();

  const rows = await db.execute<{ total_spent: string; spend_day: unknown }>(
    sql`
      INSERT INTO ${spec.table} (${keyId}, ${dayId}, ${spentId})
      VALUES (
        ${key},
        (now() AT TIME ZONE 'UTC')::date,
        CAST(${amountStr} AS bigint)
      )
      ON CONFLICT (${keyId}, ${dayId})
      DO UPDATE SET ${spentId} =
        ${spec.spentColumn} + CAST(${amountStr} AS bigint)
      RETURNING ${spec.spentColumn} AS total_spent, ${spec.dayColumn} AS spend_day
    `
  );
  const totalAfter = BigInt(rows[0]?.total_spent ?? "0");
  const dayUtc = dayString(rows[0]?.spend_day);

  if (totalAfter > cap) {
    await db.execute(sql`
      UPDATE ${spec.table}
      SET ${spentId} = GREATEST(
        CAST(0 AS bigint),
        ${spec.spentColumn} - CAST(${amountStr} AS bigint)
      )
      WHERE ${keyId} = ${key}
        AND ${dayId} = ${dayUtc}::date
    `);
    return { ok: false, totalBefore: totalAfter - amount, dayUtc };
  }
  return { ok: true, totalAfter, dayUtc };
}

/**
 * Decrement the key's spent total for `dayUtc` (the day a reservation
 * returned) by `amount`. GREATEST(0, ...) guards against a race where
 * two releases for the same reservation execute and the counter would
 * otherwise go negative.
 */
export async function releaseDailySpend(
  spec: DailySpendCounterSpec,
  key: string,
  amount: bigint,
  dayUtc: string
): Promise<void> {
  if (amount <= BigInt(0)) {
    return;
  }
  const keyId = sql.identifier(spec.keyColumn.name);
  const dayId = sql.identifier(spec.dayColumn.name);
  const spentId = sql.identifier(spec.spentColumn.name);
  const amountStr = amount.toString();
  await db.execute(sql`
    UPDATE ${spec.table}
    SET ${spentId} = GREATEST(
      CAST(0 AS bigint),
      ${spec.spentColumn} - CAST(${amountStr} AS bigint)
    )
    WHERE ${keyId} = ${key}
      AND ${dayId} = ${dayUtc}::date
  `);
}
