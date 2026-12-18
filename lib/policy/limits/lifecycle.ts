import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { policyLimitReservations, policyLimitUsage } from "@/lib/db/schema";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import type { ReservationHandle } from "./types";

/** Permanently consume the reservations an action held. */
export async function settleReservations(
  handles: readonly ReservationHandle[]
): Promise<void> {
  await Promise.all(
    handles.map((handle) =>
      db
        .update(policyLimitReservations)
        .set({ status: "settled" })
        .where(eq(policyLimitReservations.id, handle.reservationId))
    )
  );
}

/**
 * Give back the budget an action reserved but did not use.
 *
 * A failed transaction must not permanently consume a spend limit, or a run of
 * failures would exhaust a budget nothing was ever spent from.
 */
export async function releaseReservations(
  handles: readonly ReservationHandle[]
): Promise<void> {
  for (const handle of handles) {
    try {
      const [row] = await db
        .update(policyLimitReservations)
        .set({ status: "released" })
        .where(
          and(
            eq(policyLimitReservations.id, handle.reservationId),
            eq(policyLimitReservations.status, "reserved")
          )
        )
        .returning({
          usageId: policyLimitReservations.usageId,
          amount: policyLimitReservations.amount,
        });

      if (!row) {
        continue;
      }

      await db
        .update(policyLimitUsage)
        .set({
          used: sql`GREATEST(${policyLimitUsage.used} - ${row.amount}::numeric, 0)`,
          updatedAt: new Date(),
        })
        .where(eq(policyLimitUsage.id, row.usageId));
    } catch (error) {
      // A reservation that cannot be released expires on its own, so the budget
      // is returned late rather than lost. Failing the action here would turn a
      // bookkeeping problem into a refused transaction.
      logSystemWarn(
        ErrorCategory.DATABASE,
        "[PolicyLimits] Could not release a reservation",
        error,
        { reservationId: handle.reservationId }
      );
    }
  }
}

/**
 * Give back the budget of reservations nobody closed.
 *
 * Reserving takes headroom immediately and settling keeps it, so a reservation
 * nothing closes is indistinguishable from one that was spent, and the
 * organization loses that headroom for good. `expiresAt` bounds how long that
 * can last.
 *
 * Swept for one organization on its way in to reserving rather than on a timer.
 * A limit only matters to an organization that is acting, so the next action is
 * exactly when stale headroom needs to be back, and this needs no scheduler to
 * be true.
 */
export async function releaseExpiredReservations(
  organizationId: string,
  now: Date = new Date()
): Promise<void> {
  try {
    const stale = await db
      .select({ id: policyLimitReservations.id })
      .from(policyLimitReservations)
      .innerJoin(
        policyLimitUsage,
        eq(policyLimitReservations.usageId, policyLimitUsage.id)
      )
      .where(
        and(
          eq(policyLimitUsage.organizationId, organizationId),
          eq(policyLimitReservations.status, "reserved"),
          lt(policyLimitReservations.expiresAt, now)
        )
      );

    if (stale.length === 0) {
      return;
    }

    // The same path a timely release takes, so a swept reservation and a
    // released one leave the ledger in exactly the same state.
    await releaseReservations(
      stale.map((row) => ({ reservationId: row.id, sid: "expired" }))
    );
  } catch (error) {
    // Reclaiming is housekeeping. An organization that cannot sweep is only
    // tighter than it should be, and refusing the action it was about to take
    // would turn that into an outage.
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[PolicyLimits] Could not release expired reservations",
      error,
      { organizationId }
    );
  }
}
