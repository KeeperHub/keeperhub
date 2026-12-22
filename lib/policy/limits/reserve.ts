import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { policyLimitReservations, policyLimitUsage } from "@/lib/db/schema";
import type { PolicyFacts, PolicyLimit, Principal } from "../types";
import { amountFor } from "./amount";
import { exceedsCeiling } from "./ceiling";
import { releaseExpiredReservations, releaseReservations } from "./lifecycle";
import { scopeKeyFor } from "./scope";
import type { ReservationHandle, ReserveOutcome } from "./types";
import { windowStart } from "./window";

/** How long a reservation nothing settles or releases is held before sweeping. */
const RESERVATION_TTL_MS = 900_000;

async function reserveOne(input: {
  organizationId: string;
  policyId: string;
  sid: string;
  limit: PolicyLimit;
  amount: string;
  now: Date;
  scopeKey: string;
}): Promise<string | null> {
  const start = windowStart(input.limit.window, input.now);

  // The conditional update guards the conflict path only. An insert has nothing
  // to conflict with, so the first spend in a window is bounded here or not at
  // all.
  if (exceedsCeiling(input.amount, input.limit.max)) {
    return null;
  }

  const [row] = await db
    .insert(policyLimitUsage)
    .values({
      organizationId: input.organizationId,
      policyId: input.policyId,
      sid: input.sid,
      metric: input.limit.metric,
      window: input.limit.window,
      windowStart: start,
      scopeKey: input.scopeKey,
      used: input.amount,
    })
    .onConflictDoUpdate({
      // Must mirror policy_limit_usage_window_idx exactly, or Postgres finds no
      // matching unique index for the conflict and the insert errors.
      target: [
        policyLimitUsage.organizationId,
        policyLimitUsage.policyId,
        policyLimitUsage.sid,
        policyLimitUsage.metric,
        policyLimitUsage.window,
        policyLimitUsage.windowStart,
        policyLimitUsage.scopeKey,
      ],
      set: {
        used: sql`${policyLimitUsage.used} + ${input.amount}::numeric`,
        updatedAt: new Date(),
      },
      setWhere: sql`${policyLimitUsage.used} + ${input.amount}::numeric <= ${input.limit.max}::numeric`,
    })
    .returning({ id: policyLimitUsage.id });

  if (!row) {
    // The conditional update did not apply, so the window has no headroom.
    return null;
  }

  const [reservation] = await db
    .insert(policyLimitReservations)
    .values({
      usageId: row.id,
      amount: input.amount,
      expiresAt: new Date(input.now.getTime() + RESERVATION_TTL_MS),
    })
    .returning({ id: policyLimitReservations.id });

  return reservation?.id ?? null;
}

/**

/**
 * Reserve every limit attached to the statements that permitted an action.
 *
 * All or nothing: a limit that cannot be taken releases the ones already taken,
 * so a refused action leaves no budget consumed.
 */
export async function reserveLimits(input: {
  organizationId: string;
  limits: { policyId: string; sid: string; limit: PolicyLimit }[];
  facts: PolicyFacts;
  /** Required for a principal-scoped limit to get its own bucket. */
  principal?: Principal;
  now?: Date;
}): Promise<ReserveOutcome> {
  const now = input.now ?? new Date();
  await releaseExpiredReservations(input.organizationId, now);
  const taken: ReservationHandle[] = [];

  for (const entry of input.limits) {
    const amount = amountFor(entry.limit, input.facts);
    if (amount === null) {
      // A ceiling the policy states is a ceiling. An amount nobody could
      // establish is a reason to stop, not permission to proceed unmeasured.
      await releaseReservations(taken);
      return { ok: false, sid: entry.sid };
    }
    const reservationId = await reserveOne({
      organizationId: input.organizationId,
      policyId: entry.policyId,
      sid: entry.sid,
      limit: entry.limit,
      amount,
      now,
      scopeKey: scopeKeyFor(entry.limit, input.facts, input.principal),
    });

    if (!reservationId) {
      await releaseReservations(taken);
      return { ok: false, sid: entry.sid };
    }
    taken.push({ reservationId, sid: entry.sid });
  }

  return { ok: true, reservations: taken };
}
