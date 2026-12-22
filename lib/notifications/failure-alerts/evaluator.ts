import "server-only";

import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";
import { scheduleDispatchKey } from "@/keeperhub-scheduler/lib/dispatch-key";
import { db } from "@/lib/db";
import {
  failureAlertDeliveries,
  failureAlertHeartbeat,
  organization,
  orgFailureAlertSettings,
  pendingTransactions,
  workflowExecutions,
  workflowFailureAlertQueue,
  workflowFailureIncidents,
  workflowSchedules,
  workflows,
} from "@/lib/db/schema";
import type { FailureIncidentResolution } from "@/lib/db/schema-failure-alerts";
import type { Tx } from "@/lib/db/tx";
import { ErrorCategory, logSystemError, logSystemWarn } from "@/lib/logging";
import {
  loadOrgMembers,
  type OrgMember,
} from "@/lib/notifications/org-recipients";
import { isBundleSendEnabledForOrg } from "@/lib/web3/bundles/rollout";
import { workflowExecutableConditions } from "@/lib/workflow/executable";
import { acceptedRunSql } from "@/lib/workflow/refused-runs";
import { WorkflowTriggerEnum } from "@/lib/workflow/store";
import type { TriggerNodeLike } from "@/lib/workflow/trigger-display-key";
import {
  ALERT_REQUEUE_AFTER_MS,
  BACKUP_AFTER_MS,
  DEFAULT_THRESHOLD,
  DIGEST_PULL_IN_MS,
  EVALUATE_BUDGET_MS,
  EVALUATE_HEARTBEAT,
  GROUP_ALERTS_FROM,
  MAX_REMINDERS,
  MAX_WORKFLOWS_PER_RUN,
  MISSED_RUNS_PLATFORM_ALERT,
  MISSED_SCAN_LIMIT,
  OUT_OF_FUNDS_THRESHOLD,
  PAGERDUTY_IN_FLIGHT_MS,
  RECOVERY_HOLD_MS,
  REFUSAL_RECENT_MS,
  REFUSALS_STOPPED_MS,
  REFUSED_RUNS_THRESHOLD,
  REMINDER_INTERVAL_MS,
} from "./constants";
import {
  disableForOpenIncident,
  heldWhileDisabled,
  isHeld,
  recordDisable,
  turnOffForIncident,
} from "./disable-at-limit";
import { heldSql } from "./held-sql";
import {
  DISPATCH_TOLERANCE_MS,
  missedDueAt,
  nextDueAfter,
  ranRecentlyCutoff,
} from "./missed-runs";
import { activePause } from "./org-pause";
import {
  type EffectivePolicy,
  ensureOrgSettings,
  isWorkflowAlertsPaused,
  loadChannels,
  loadEffectivePolicy,
  loadOrgPolicy,
  resolveRecipientEmails,
} from "./policy";
import {
  buildMessageRows,
  type DeliveryInsert,
  groupScope,
  incidentScope,
  insertDeliveries,
  pagerDutyConnectionOf,
  rowsForPolicy,
  withPagerDutyConnection,
} from "./queue-rows";
import { isFailureAlertsEnabledForOrg, splitByRollout } from "./rollout";
import { lockOrgSettings } from "./settings";
import { SKIP_REASON } from "./stored-reasons";
import {
  decide,
  isPlatformSide,
  landedSince,
  type StreakRun,
  summarizeNotLanding,
  summarizeStreak,
} from "./streak";
import {
  AUTOMATED_RUN_SQL,
  beforeBucket,
  loadNewestRefusal,
  loadRefusalStreak,
  loadStreakRuns,
  REFUSED_RUN_SQL,
  type RefusedRun,
} from "./streak-runs";
import { isRefusedIncident } from "./view-types";
import { endPauseBecauseItWorks } from "./workflow-pause-notices";
import {
  AUTOMATIC_TRIGGERS,
  runsOnItsOwn,
  workflowTriggerType,
} from "./workflow-trigger";

const MIN_STREAK_WINDOW = 10;
const STREAK_WINDOW_MULTIPLIER = 4;
const LEASE = sql`now() + interval '5 minutes'`;
/** A run that counts as the workflow running: automated, not deleted, not refused before it started. */
const COUNTED_RUN_SQL = sql`(${AUTOMATED_RUN_SQL}
  AND ${workflowExecutions.deletedAt} IS NULL
  AND NOT ${REFUSED_RUN_SQL})`;
/** A counted run a worker actually picked up; a placeholder or queued row has not started. */
const STARTED_RUN_SQL = sql`(${COUNTED_RUN_SQL}
  AND ${workflowExecutions.status} NOT IN ('phantom', 'pending'))`;

type WorkflowRow = {
  id: string;
  name: string;
  organizationId: string;
  enabled: boolean;
  deletedAt: Date | null;
  deactivatedAt: Date | null;
  nodes: TriggerNodeLike[];
  /** A deactivated or halted org runs nothing, whatever its workflows say. */
  orgDeactivatedAt: Date | null;
  orgHaltedAt: Date | null;
};

type IncidentRow = typeof workflowFailureIncidents.$inferSelect;

type OpenedIncident = {
  id: string;
  organizationId: string;
  workflowId: string;
  /** Its workflow was turned off as the incident opened. */
  workflowDisabled?: boolean;
  /** Org-wide pause: the alert waits until the pause ends. */
  holdUntil?: Date;
  /** Refused: always its own alert, never in a grouped one. */
  refused?: boolean;
};

export type EvaluationStats = {
  workflowsEvaluated: number;
  incidentsOpened: number;
  incidentsResolved: number;
  remindersQueued: number;
  messagesQueued: number;
  schedulesLate: number;
};

export function emptyStats(): EvaluationStats {
  return {
    workflowsEvaluated: 0,
    incidentsOpened: 0,
    incidentsResolved: 0,
    remindersQueued: 0,
    messagesQueued: 0,
    schedulesLate: 0,
  };
}

/** One claim's rows share its lease, kept as Postgres text (a raw Date parses as local time). */
type Claimed = { workflowId: string; lease: string; fedAt: string | null };

/** Claim due workflows with a five-minute lease, skipping ones this cycle already took. */
async function claimQueue(skip: ReadonlySet<string>): Promise<Claimed[]> {
  const notSkipped =
    skip.size > 0
      ? sql`AND workflow_id NOT IN (${sql.join(
          [...skip].map((id) => sql`${id}`),
          sql`, `
        )})`
      : sql``;
  const rows = await db.execute<{
    workflow_id: string;
    lease: string;
    fed_at: string | null;
  }>(sql`
    UPDATE ${workflowFailureAlertQueue}
    SET due_at = ${LEASE}
    WHERE workflow_id IN (
      SELECT workflow_id FROM ${workflowFailureAlertQueue}
      WHERE due_at <= now() ${notSkipped}
      ORDER BY due_at
      LIMIT ${MAX_WORKFLOWS_PER_RUN}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING workflow_id, due_at::text AS lease, fed_at::text AS fed_at
  `);
  return [...rows].map((row) => ({
    workflowId: row.workflow_id,
    lease: row.lease,
    fedAt: row.fed_at,
  }));
}

async function releaseQueue(
  workflowId: string,
  lease: string,
  recheckAt: Date | null
): Promise<void> {
  if (recheckAt) {
    // ISO string: the raw sql template sends a Date as local-time text.
    const at = recheckAt.toISOString();
    await db.execute(sql`
      UPDATE ${workflowFailureAlertQueue}
      SET due_at = CASE WHEN due_at = ${lease}::timestamp
                        THEN (${at}::timestamptz AT TIME ZONE 'UTC')
                        ELSE LEAST(due_at, ${at}::timestamptz AT TIME ZONE 'UTC') END
      WHERE workflow_id = ${workflowId}
    `);
    return;
  }
  await db.execute(sql`
    DELETE FROM ${workflowFailureAlertQueue}
    WHERE workflow_id = ${workflowId} AND due_at = ${lease}::timestamp
  `);
}

const idList = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `
  );

/** Drop claimed rows of orgs outside the rollout (or gone) in bulk, keeping the rest. */
async function dropOutsideRollout(
  claimed: Claimed[],
  lease: string
): Promise<Claimed[]> {
  if (claimed.length === 0) {
    return [];
  }
  const owners = await db
    .select({ id: workflows.id, organizationId: workflows.organizationId })
    .from(workflows)
    .where(
      inArray(
        workflows.id,
        claimed.map((row) => row.workflowId)
      )
    );
  const orgOf = new Map(owners.map((row) => [row.id, row.organizationId]));
  const { kept, dropped } = splitByRollout(claimed, (row) =>
    orgOf.get(row.workflowId)
  );
  if (dropped.length > 0) {
    await db.execute(sql`
      DELETE FROM ${workflowFailureAlertQueue}
      WHERE workflow_id IN (${idList(dropped.map((row) => row.workflowId))})
        AND due_at = ${lease}::timestamp
    `);
  }
  return kept;
}

/** Hand back claimed rows the budget did not reach, due now. */
async function handBack(rows: Claimed[], lease: string): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  await db.execute(sql`
    UPDATE ${workflowFailureAlertQueue} SET due_at = now()
    WHERE workflow_id IN (${idList(rows.map((row) => row.workflowId))})
      AND due_at = ${lease}::timestamp
  `);
}

/** While the rollout is off nothing is evaluated: the trigger still queues every run, so clear it. */
export async function clearQueueWhileOff(): Promise<void> {
  const rows = await db.execute<{ fed_at: string | null }>(sql`
    DELETE FROM ${workflowFailureAlertQueue}
    WHERE workflow_id IN (
      SELECT workflow_id FROM ${workflowFailureAlertQueue}
      WHERE due_at <= now()
      LIMIT 5000
      FOR UPDATE SKIP LOCKED
    )
    RETURNING fed_at::text AS fed_at
  `);
  // Still proof the trigger works, so turning alerts on does not page.
  const cleared = [...rows];
  if (cleared.length > 0) {
    await beat(cleared.length, newestFed(cleared.map((row) => row.fed_at)));
  }
}

/** The newest of Postgres timestamp texts (same format, so they sort as strings). */
function newestFed(fedAts: (string | null)[]): string | null {
  return fedAts.reduce<string | null>(
    (newest, at) => (at && (!newest || at > newest) ? at : newest),
    null
  );
}

async function loadWorkflow(workflowId: string): Promise<WorkflowRow | null> {
  const [row] = await db
    .select({
      id: workflows.id,
      name: workflows.name,
      organizationId: workflows.organizationId,
      enabled: workflows.enabled,
      deletedAt: workflows.deletedAt,
      deactivatedAt: workflows.deactivatedAt,
      nodes: workflows.nodes,
      orgDeactivatedAt: organization.deactivatedAt,
      orgHaltedAt: organization.haltedAt,
    })
    .from(workflows)
    .leftJoin(organization, eq(organization.id, workflows.organizationId))
    .where(eq(workflows.id, workflowId))
    .limit(1);
  return row ?? null;
}

async function loadOpenIncident(
  workflowId: string
): Promise<IncidentRow | null> {
  const [row] = await db
    .select()
    .from(workflowFailureIncidents)
    .where(
      and(
        eq(workflowFailureIncidents.workflowId, workflowId),
        isNull(workflowFailureIncidents.resolvedAt)
      )
    )
    .limit(1);
  return row ?? null;
}

/** A halted org is not inactive: its incidents stay open but quiet, so lifting the halt does not re-alert. */
export function inactiveResolution(
  workflow: Pick<
    WorkflowRow,
    "deletedAt" | "deactivatedAt" | "enabled" | "orgDeactivatedAt"
  >,
  trigger: string | null
): FailureIncidentResolution | null {
  if (workflow.deletedAt) {
    return "deleted";
  }
  if (
    workflow.deactivatedAt ||
    !workflow.enabled ||
    workflow.orgDeactivatedAt
  ) {
    return "disabled";
  }
  if (!runsOnItsOwn(trigger)) {
    return "manual_trigger";
  }
  return null;
}

/** Which incidents continue one another inside the recovery hold. */
type HoldKind = "failure" | "refused" | "not_landing";

const holdKindOf = (openedBy: string): HoldKind =>
  openedBy === "refused" || openedBy === "not_landing" ? openedBy : "failure";

/** holdKindOf in SQL: incidents of this hold kind. */
function holdKindSql(kind: HoldKind): SQL {
  const by = workflowFailureIncidents.openedBy;
  return kind === "failure"
    ? sql`${by} NOT IN ('refused', 'not_landing')`
    : sql`${by} = ${kind}`;
}

/** What closes an incident of this kind and holds its recovery: a not-landing one also by a failed run. */
const HELD_CLOSES: Record<HoldKind, readonly FailureIncidentResolution[]> = {
  failure: ["success"],
  refused: ["ran"],
  not_landing: ["success", "ran"],
};

/**
 * Reopen the incident of this kind a recent success (or, for a refused one, an
 * accepted run; for a not-landing one, also a failed run) closed, unless its recovery went out.
 */
async function reopenRecovered(
  workflowId: string,
  failedAt: Date,
  now: Date,
  kind: HoldKind = "failure"
): Promise<IncidentRow | null> {
  // The newest of this kind: an incident of another kind closed since must not hide it (alternating kinds flap).
  const [last] = await db
    .select()
    .from(workflowFailureIncidents)
    .where(
      and(
        eq(workflowFailureIncidents.workflowId, workflowId),
        isNotNull(workflowFailureIncidents.resolvedAt),
        holdKindSql(kind)
      )
    )
    .orderBy(desc(workflowFailureIncidents.resolvedAt))
    .limit(1);
  const closedBy = last?.resolvedReason;
  const heldClose = closedBy != null && HELD_CLOSES[kind].includes(closedBy);
  if (
    !(last?.resolvedAt && heldClose) ||
    // Bundles that missed are their own condition: a failure never continues it.
    holdKindOf(last.openedBy) !== kind ||
    failedAt.getTime() >= last.resolvedAt.getTime() + RECOVERY_HOLD_MS
  ) {
    return null;
  }
  // Only a refusal (a miss) after the run that closed it reopens it.
  if (kind !== "failure" && last.resolvingExecutionId) {
    const [ran] = await db
      .select({ startedAt: workflowExecutions.startedAt })
      .from(workflowExecutions)
      .where(eq(workflowExecutions.id, last.resolvingExecutionId))
      .limit(1);
    if (ran && failedAt <= ran.startedAt) {
      return null;
    }
  }
  return await db.transaction(async (tx: Tx) => {
    const recovery = and(
      eq(failureAlertDeliveries.incidentId, last.id),
      eq(failureAlertDeliveries.kind, "recovery")
    );
    const held = await tx
      .select({
        state: failureAlertDeliveries.state,
        attempts: failureAlertDeliveries.attempts,
      })
      .from(failureAlertDeliveries)
      .where(recovery)
      .for("update");
    if (
      held.some(
        (row) =>
          row.attempts > 0 ||
          !(row.state === "pending" || row.state === "skipped")
      )
    ) {
      return null;
    }
    await tx
      .update(failureAlertDeliveries)
      .set({
        state: "skipped",
        lastError: SKIP_REASON.failedAgain,
        updatedAt: now,
      })
      .where(and(recovery, eq(failureAlertDeliveries.state, "pending")));
    const [row] = await tx
      .update(workflowFailureIncidents)
      .set({
        resolvedAt: null,
        resolvedReason: null,
        resolvingExecutionId: null,
      })
      .where(
        and(
          eq(workflowFailureIncidents.id, last.id),
          isNotNull(workflowFailureIncidents.resolvedAt)
        )
      )
      .returning();
    if (row && (closedBy === "success" || closedBy === "ran")) {
      await reviveWithdrawn(tx, row, now, closedBy);
    }
    return row ?? null;
  });
}

/** Alerts and reminders the success withdrew before delivery are owed again: due now, or when an org pause ends. */
async function reviveWithdrawn(
  tx: Tx,
  incident: IncidentRow,
  now: Date,
  closedBy: "success" | "ran"
): Promise<void> {
  const [settings] = await tx
    .select({ pausedUntil: orgFailureAlertSettings.pausedUntil })
    .from(orgFailureAlertSettings)
    .where(eq(orgFailureAlertSettings.organizationId, incident.organizationId));
  const due = activePause(settings?.pausedUntil ?? null, now) ?? now;
  const withdrawn = await tx
    .select({
      id: failureAlertDeliveries.id,
      channel: failureAlertDeliveries.channel,
      attempts: failureAlertDeliveries.attempts,
      backupAt: failureAlertDeliveries.backupAt,
    })
    .from(failureAlertDeliveries)
    .where(
      and(
        eq(failureAlertDeliveries.incidentId, incident.id),
        inArray(failureAlertDeliveries.kind, ["alert", "reminder"]),
        eq(failureAlertDeliveries.isBackup, false),
        eq(failureAlertDeliveries.state, "skipped"),
        eq(failureAlertDeliveries.lastError, SKIP_REASON[closedBy])
      )
    );
  for (const row of withdrawn) {
    await tx
      .update(failureAlertDeliveries)
      .set({
        state: row.attempts > 0 ? "retrying" : "pending",
        nextAttemptAt: due,
        // backupAt also marks when it first became due (see dueSince).
        backupAt: row.backupAt
          ? new Date(due.getTime() + BACKUP_AFTER_MS[row.channel])
          : null,
        // Its backups are queued again if it is still undelivered at backupAt.
        backupSentAt: null,
        lastError: null,
        updatedAt: now,
      })
      .where(eq(failureAlertDeliveries.id, row.id));
  }
  // Withdrawn backups stay withdrawn; renamed so they do not block the new ones.
  const renamed = await tx
    .update(failureAlertDeliveries)
    .set({
      dedupKey: sql`${failureAlertDeliveries.dedupKey} || '|withdrawn:' || ${failureAlertDeliveries.id}`,
    })
    .where(
      and(
        eq(failureAlertDeliveries.incidentId, incident.id),
        eq(failureAlertDeliveries.isBackup, true),
        eq(failureAlertDeliveries.state, "skipped"),
        eq(failureAlertDeliveries.lastError, SKIP_REASON[closedBy]),
        sql`${failureAlertDeliveries.dedupKey} NOT LIKE '%|withdrawn:%'`
      )
    )
    .returning({
      kind: failureAlertDeliveries.kind,
      sequence: failureAlertDeliveries.sequence,
    });
  // A failed or capped primary whose backup was withdrawn reached nobody: owe it a fresh backup.
  for (const backup of new Map(
    renamed.map((row) => [`${row.kind}|${row.sequence}`, row])
  ).values()) {
    await tx
      .update(failureAlertDeliveries)
      // nextAttemptAt holds a never-sent one until an org pause ends, as fireBackups reads it.
      .set({
        backupSentAt: null,
        backupAt: due,
        nextAttemptAt: due,
        updatedAt: now,
      })
      .where(
        and(
          eq(failureAlertDeliveries.incidentId, incident.id),
          eq(failureAlertDeliveries.isBackup, false),
          eq(failureAlertDeliveries.kind, backup.kind),
          eq(failureAlertDeliveries.sequence, backup.sequence),
          inArray(failureAlertDeliveries.kind, ["alert", "reminder"]),
          inArray(failureAlertDeliveries.state, ["failed", "capped"])
        )
      );
  }
}

/** The newest run since `since`: "started" skips unclaimed rows; "accepted" also refusals and platform failures. */
async function latestRunSince(
  workflowId: string,
  since: Date,
  kind: "started" | "accepted"
): Promise<{
  id: string;
  status: string;
  errorType: string | null;
  startedAt: Date;
} | null> {
  const [run] = await db
    .select({
      id: workflowExecutions.id,
      status: workflowExecutions.status,
      errorType: workflowExecutions.errorType,
      startedAt: workflowExecutions.startedAt,
    })
    .from(workflowExecutions)
    .where(
      and(
        eq(workflowExecutions.workflowId, workflowId),
        gt(workflowExecutions.startedAt, since),
        kind === "accepted"
          ? acceptedRunSql(workflowExecutions)
          : STARTED_RUN_SQL
      )
    )
    .orderBy(desc(workflowExecutions.startedAt))
    .limit(1);
  return run ?? null;
}

/** Close an incident: a page is always resolved; email and chat hear only a wanted recovery. */
async function closeIncident(params: {
  incident: IncidentRow;
  reason: FailureIncidentResolution;
  resolvingExecutionId: string | null;
  notifyRecovery: boolean;
  now: Date;
  stats: EvaluationStats;
  /** Extra context for the recovery message (e.g. the run that ended it failed). */
  recoveryContext?: Record<string, unknown>;
}): Promise<void> {
  const { incident, reason, now, stats } = params;
  // One transaction, or a closed incident could leave its page open forever.
  await db.transaction(async (tx) => {
    const closed = await tx
      .update(workflowFailureIncidents)
      .set({
        resolvedAt: now,
        resolvedReason: reason,
        resolvingExecutionId: params.resolvingExecutionId,
      })
      .where(
        and(
          eq(workflowFailureIncidents.id, incident.id),
          isNull(workflowFailureIncidents.resolvedAt)
        )
      )
      .returning({ id: workflowFailureIncidents.id });
    if (closed.length === 0) {
      return;
    }
    stats.incidentsResolved += 1;

    const prior = await tx
      .select({
        channel: failureAlertDeliveries.channel,
        channelId: failureAlertDeliveries.channelId,
        recipient: failureAlertDeliveries.recipient,
        state: failureAlertDeliveries.state,
        attempts: failureAlertDeliveries.attempts,
        context: failureAlertDeliveries.context,
        createdAt: failureAlertDeliveries.createdAt,
      })
      .from(failureAlertDeliveries)
      .where(
        and(
          eq(failureAlertDeliveries.organizationId, incident.organizationId),
          sql`(${failureAlertDeliveries.incidentId} = ${incident.id} OR ${failureAlertDeliveries.context} @> ${JSON.stringify({ incidentIds: [incident.id] })}::jsonb)`,
          inArray(failureAlertDeliveries.kind, ["alert", "reminder"])
        )
      );

    await tx
      .update(failureAlertDeliveries)
      .set({
        state: "skipped",
        lastError: SKIP_REASON[reason],
        updatedAt: now,
      })
      .where(
        and(
          eq(failureAlertDeliveries.incidentId, incident.id),
          inArray(failureAlertDeliveries.state, ["pending", "retrying"])
        )
      );

    const rows: DeliveryInsert[] = [];
    const seen = new Set<string>();
    const wantRecovery =
      (reason === "success" || reason === "ran") && params.notifyRecovery;
    // A reopened incident recovers again: a new sequence, so its rows are not deduped away.
    const [prev] = await tx
      .select({
        next: sql<number>`coalesce(max(${failureAlertDeliveries.sequence}) + 1, 0)::int`,
      })
      .from(failureAlertDeliveries)
      .where(
        and(
          eq(failureAlertDeliveries.incidentId, incident.id),
          eq(failureAlertDeliveries.kind, "recovery")
        )
      );
    // Held as reopenRecovered reads it: a failure (refusal, miss) in the hold reopens it.
    const held = HELD_CLOSES[holdKindOf(incident.openedBy)].includes(reason);
    const sendAt = held ? new Date(now.getTime() + RECOVERY_HOLD_MS) : now;
    const keyOf = (row: (typeof prior)[number]): string =>
      `${row.channel}:${row.channelId ?? ""}:${row.recipient}`;
    // The latest delivered page to a method lends its connection (else the latest page).
    const connections = new Map<
      string,
      { id: string; delivered: boolean; at: number }
    >();
    for (const row of prior) {
      const id = pagerDutyConnectionOf(row.context);
      const delivered = row.state === "delivered";
      const at = row.createdAt.getTime();
      const kept = connections.get(keyOf(row));
      const better =
        !kept ||
        (delivered && !kept.delivered) ||
        (delivered === kept.delivered && at > kept.at);
      if (id && better) {
        connections.set(keyOf(row), { id, delivered, at });
      }
    }
    for (const row of prior) {
      const pagerDuty = row.channel === "pagerduty";
      // Delay the resolve so it lands after a page still in flight.
      const inFlight = pagerDuty && row.state === "sending";
      // A timed-out page may have landed; resolving an unknown key is harmless.
      const maybePaged = pagerDuty && row.attempts > 0;
      const reached = row.state === "delivered";
      if (
        !(pagerDuty
          ? reached || inFlight || maybePaged
          : wantRecovery && reached)
      ) {
        continue;
      }
      const key = keyOf(row);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const due = Math.max(
        sendAt.getTime(),
        inFlight ? now.getTime() + PAGERDUTY_IN_FLIGHT_MS : 0
      );
      // The resolve goes through the page's connection, even if its method is removed by then.
      const connection = pagerDuty ? connections.get(key)?.id : undefined;
      rows.push({
        scope: incidentScope(incident.id),
        organizationId: incident.organizationId,
        incidentId: incident.id,
        kind: "recovery",
        sequence: prev?.next ?? 0,
        channel: row.channel,
        channelId: row.channelId,
        recipient: row.recipient,
        context: connection
          ? withPagerDutyConnection(params.recoveryContext, {
              kind: "pagerduty",
              integrationId: connection,
            })
          : params.recoveryContext,
        nextAttemptAt: new Date(due),
        // Not a backup trigger (recoveries have none): dueSince reads the hold from it.
        backupAt: new Date(due + BACKUP_AFTER_MS[row.channel]),
      });
    }
    stats.messagesQueued += await insertDeliveries(rows, tx);
  });
}

const LAUNCH_SCANS_PER_CYCLE = 20;
const cycles = new WeakMap<
  EvaluationStats,
  { orgsSeen: Set<string>; launchScans: number }
>();

/** Per-cycle bookkeeping, keyed by the cycle's stats object. */
function cycleState(stats: EvaluationStats): {
  orgsSeen: Set<string>;
  launchScans: number;
} {
  let state = cycles.get(stats);
  if (!state) {
    state = { orgsSeen: new Set(), launchScans: 0 };
    cycles.set(stats, state);
  }
  return state;
}

/** What a recovery says about the run that ended an incident: any failure but KeeperHub's side is told as one, as before the kinds. */
function ranContext(run: {
  startedAt: Date;
  status: string;
  errorType: string | null;
}): Record<string, unknown> {
  return {
    ranAt: run.startedAt.toISOString(),
    ...(run.status === "error" && !isPlatformSide(run)
      ? { ranButFailed: true }
      : {}),
  };
}

/** An open refused incident takes the newest refusal, then ends with a run accepted after it (true: evaluate again). */
async function followRefused(
  incident: IncidentRow,
  notifyRecovery: boolean,
  now: Date,
  stats: EvaluationStats
): Promise<boolean> {
  // An hourly row moves its refusal time forward: read it before trusting a later run.
  const newest = await loadNewestRefusal(
    incident.workflowId,
    incident.lastFailedAt
  );
  let current = incident;
  if (newest && newest.refusedAt > incident.lastFailedAt) {
    current = { ...incident, ...refusalFields(newest) };
    await db
      .update(workflowFailureIncidents)
      .set(refusalFields(newest))
      .where(
        and(
          eq(workflowFailureIncidents.id, incident.id),
          isNull(workflowFailureIncidents.resolvedAt)
        )
      );
  }
  // Refused runs end only with a run that was really accepted.
  const accepted = await latestRunSince(
    incident.workflowId,
    current.lastFailedAt,
    "accepted"
  );
  if (!accepted) {
    return false;
  }
  await closeIncident({
    incident: current,
    reason: "ran",
    resolvingExecutionId: accepted.id,
    notifyRecovery,
    now,
    stats,
    recoveryContext: ranContext(accepted),
  });
  return true;
}

/** The newest refusal, as a refused incident stores it (isRefusedIncident); refused at = its newest refusal. */
function refusalFields(newest: RefusedRun): {
  lastFailedAt: Date;
  lastFailedExecutionId: string;
  lastError: string;
} {
  return {
    lastFailedAt: newest.refusedAt,
    lastFailedExecutionId: newest.id,
    lastError: newest.error ?? "",
  };
}

/** Its newest attempts were all refused: a "refused" incident, held by an org or workflow pause; it never turns the workflow off. */
async function openIfRefused(
  workflow: WorkflowRow,
  policy: EffectivePolicy,
  now: Date,
  opened: OpenedIncident[],
  stats: EvaluationStats
): Promise<Date | null> {
  const [newest] =
    (await loadRefusalStreak(workflow.id, 1, policy.countingSince)) ?? [];
  if (!newest) {
    return null;
  }
  const orgPause = activePause(policy.orgPausedUntil, now);
  if (orgPause) {
    return orgPause;
  }
  if (isWorkflowAlertsPaused(policy, now)) {
    return policy.workflowPausedUntil;
  }
  // One refusal after the accepted run, inside the recovery hold: the incident it closed continues.
  const reopened = await reopenRecovered(
    workflow.id,
    newest.refusedAt,
    now,
    "refused"
  );
  if (reopened) {
    await db
      .update(workflowFailureIncidents)
      .set(refusalFields(newest))
      .where(eq(workflowFailureIncidents.id, reopened.id));
    return null;
  }
  const first = (
    await loadRefusalStreak(
      workflow.id,
      REFUSED_RUNS_THRESHOLD,
      policy.countingSince
    )
  )?.at(-1);
  if (!first) {
    return null;
  }
  const [row] = await db
    .insert(workflowFailureIncidents)
    .values({
      organizationId: workflow.organizationId,
      workflowId: workflow.id,
      openedBy: "refused",
      threshold: policy.threshold,
      failureCount: 0,
      firstFailedAt: first.startedAt,
      ...refusalFields(newest),
      lastNotifiedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: workflowFailureIncidents.id });
  if (row) {
    stats.incidentsOpened += 1;
    opened.push({
      id: row.id,
      organizationId: workflow.organizationId,
      workflowId: workflow.id,
      refused: true,
    });
  }
  return null;
}

// Pod clocks differ: a row a run wrote is never this much older than its start.
const BUNDLE_CLOCK_SLACK_MS = 60_000;

/**
 * Whether a bundle this run sent was mined: a confirmed row whose mined hash
 * this run signed, even if a later run sent at that nonce since. Only rows
 * written since the run started (less pod clock skew) are read.
 */
async function bundleLandedIn(landed: {
  id: string;
  startedAt: Date;
}): Promise<boolean> {
  const executionId = landed.id;
  const rows = await db
    .select({
      txHash: pendingTransactions.txHash,
      bundleRuns: pendingTransactions.bundleRuns,
    })
    .from(pendingTransactions)
    .where(
      and(
        eq(pendingTransactions.status, "confirmed"),
        gt(
          pendingTransactions.submittedAt,
          new Date(landed.startedAt.getTime() - BUNDLE_CLOCK_SLACK_MS)
        ),
        sql`${pendingTransactions.bundleRuns} @> ${JSON.stringify([{ executionId }])}::jsonb`
      )
    );
  return rows.some((row) =>
    row.bundleRuns.some(
      (run) =>
        run.executionId === executionId && run.hashes.includes(row.txHash)
    )
  );
}

/** An open not-landing incident ends with a run that landed or failed (true: evaluate again). */
async function followNotLanding(
  incident: IncidentRow,
  runs: readonly StreakRun[],
  policy: EffectivePolicy,
  notifyRecovery: boolean,
  now: Date,
  stats: EvaluationStats
): Promise<boolean> {
  const landed = landedSince(runs, incident.firstFailedAt, policy.counted);
  if (landed) {
    let recoveryContext: Record<string, unknown> | undefined;
    if (landed.status !== "success") {
      recoveryContext = ranContext(landed);
    } else if (await bundleLandedIn(landed)) {
      // "Landing again" only when this run's own bundle was mined.
      recoveryContext = { bundleLanded: true };
    }
    await closeIncident({
      incident,
      reason: landed.status === "success" ? "success" : "ran",
      resolvingExecutionId: landed.id,
      notifyRecovery,
      now,
      stats,
      ...(recoveryContext && { recoveryContext }),
    });
    return true;
  }
  const streak = summarizeNotLanding(
    runs,
    policy.countingSince,
    1,
    policy.counted
  );
  if (streak) {
    await db
      .update(workflowFailureIncidents)
      .set({
        failureCount: Math.max(incident.failureCount, streak.count),
        lastFailedAt: streak.lastFailedAt,
        lastFailedExecutionId: streak.lastRunId,
        lastError: streak.lastError,
      })
      .where(
        and(
          eq(workflowFailureIncidents.id, incident.id),
          isNull(workflowFailureIncidents.resolvedAt)
        )
      );
  }
  return false;
}

/**
 * Its newest `threshold` runs all ended not landed: a "not_landing" incident,
 * held by an org or workflow pause. It neither counts toward nor ends the
 * failure streak, and never turns the workflow off.
 */
async function openIfNotLanding(
  workflow: WorkflowRow,
  policy: EffectivePolicy,
  runs: readonly StreakRun[],
  now: Date,
  opened: OpenedIncident[],
  stats: EvaluationStats
): Promise<Date | null> {
  const missing = summarizeNotLanding(
    runs,
    policy.countingSince,
    1,
    policy.counted
  );
  if (!missing) {
    return null;
  }
  const orgPause = activePause(policy.orgPausedUntil, now);
  if (orgPause) {
    return orgPause;
  }
  if (isWorkflowAlertsPaused(policy, now)) {
    return policy.workflowPausedUntil;
  }
  // Missing again inside the recovery hold: the incident a landing closed continues.
  const reopened = await reopenRecovered(
    workflow.id,
    missing.firstFailedAt,
    now,
    "not_landing"
  );
  if (reopened) {
    await db
      .update(workflowFailureIncidents)
      .set({
        failureCount: Math.max(reopened.failureCount, missing.count),
        lastFailedAt: missing.lastFailedAt,
        lastFailedExecutionId: missing.lastRunId,
        lastError: missing.lastError,
      })
      .where(eq(workflowFailureIncidents.id, reopened.id));
    return null;
  }
  if (missing.count < policy.threshold) {
    return null;
  }
  const streak = missing;
  const [row] = await db
    .insert(workflowFailureIncidents)
    .values({
      organizationId: workflow.organizationId,
      workflowId: workflow.id,
      openedBy: "not_landing",
      threshold: policy.threshold,
      failureCount: streak.count,
      firstFailedAt: streak.firstFailedAt,
      lastFailedAt: streak.lastFailedAt,
      lastFailedExecutionId: streak.lastRunId,
      openingExecutionId: streak.lastRunId,
      lastError: streak.lastError,
      lastNotifiedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: workflowFailureIncidents.id });
  if (row) {
    stats.incidentsOpened += 1;
    opened.push({
      id: row.id,
      organizationId: workflow.organizationId,
      workflowId: workflow.id,
    });
  }
  return null;
}

/**
 * Whether the failure rules would open (and send) a failure incident now, as the path below decides it
 * with no incident open; else when to look again (time rule, or a pause holding it).
 */
function failureTakesOver(
  policy: EffectivePolicy,
  summary: ReturnType<typeof summarizeStreak>,
  disableReached: boolean,
  now: Date,
  orgPause: Date | null
): "take-over" | Date | null {
  const decision = decide({
    summary,
    threshold: policy.threshold,
    timeLimitMinutes: policy.timeLimitMinutes,
    hasOpenIncident: false,
    now,
  });
  if (decision.kind === "recheck") {
    return decision.at;
  }
  if (decision.kind !== "open") {
    return null;
  }
  // A pause that holds the failure alert holds the miss's too: keep it until the pause ends.
  const disables =
    policy.disableWorkflow && decision.by !== "time" && disableReached;
  if (orgPause && !disables) {
    return orgPause;
  }
  if (isWorkflowAlertsPaused(policy, now) && !disables) {
    return policy.workflowPausedUntil;
  }
  return "take-over";
}

/**
 * A failure incident opened or continued: a held "the last run failed instead" recovery of a not-landing
 * incident a failed run closed would arrive after the failure alert, so email and chat do not get it.
 */
async function withdrawFailedInsteadRecoveries(
  workflowId: string,
  now: Date
): Promise<void> {
  await db
    .update(failureAlertDeliveries)
    .set({
      state: "skipped",
      lastError: SKIP_REASON.failedAgain,
      updatedAt: now,
    })
    .where(
      and(
        eq(failureAlertDeliveries.kind, "recovery"),
        // A page is still resolved: the warning must not stay open in PagerDuty.
        ne(failureAlertDeliveries.channel, "pagerduty"),
        eq(failureAlertDeliveries.state, "pending"),
        eq(failureAlertDeliveries.attempts, 0),
        inArray(
          failureAlertDeliveries.incidentId,
          db
            .select({ id: workflowFailureIncidents.id })
            .from(workflowFailureIncidents)
            .where(
              and(
                eq(workflowFailureIncidents.workflowId, workflowId),
                eq(workflowFailureIncidents.openedBy, "not_landing"),
                eq(workflowFailureIncidents.resolvedReason, "ran")
              )
            )
        )
      )
    );
}

function earliest(...dates: (Date | null)[]): Date | null {
  let first: Date | null = null;
  for (const date of dates) {
    if (date && (!first || date < first)) {
      first = date;
    }
  }
  return first;
}

/** Evaluate one workflow; returns when to recheck without a new run, or null. */
async function evaluateWorkflow(
  workflowId: string,
  now: Date,
  opened: OpenedIncident[],
  stats: EvaluationStats
): Promise<Date | null> {
  const workflow = await loadWorkflow(workflowId);
  if (!(workflow && isFailureAlertsEnabledForOrg(workflow.organizationId))) {
    return null;
  }
  stats.workflowsEvaluated += 1;

  let open = await loadOpenIncident(workflowId);
  const inactiveReason = inactiveResolution(
    workflow,
    workflowTriggerType(workflow.nodes)
  );
  const org = await loadOrgPolicy(workflow.organizationId);
  if (inactiveReason) {
    if (open && !heldWhileDisabled(open, workflow, inactiveReason)) {
      await closeIncident({
        incident: open,
        reason: inactiveReason,
        resolvingExecutionId: null,
        notifyRecovery: org.notifyRecovery,
        now,
        stats,
      });
    }
    return null;
  }
  if (workflow.orgHaltedAt) {
    return null;
  }

  // Once per org per cycle: on rollout day thousands of runs share a few orgs.
  const cycle = cycleState(stats);
  if (!cycle.orgsSeen.has(workflow.organizationId)) {
    cycle.orgsSeen.add(workflow.organizationId);
    await ensureOrgSettings(workflow.organizationId, now);
    // A failed notice is retried next cycle and must not hold up this evaluation.
    await queueLaunchNotice(workflow.organizationId, now, stats).catch(
      (error: unknown) => {
        logSystemError(
          ErrorCategory.WORKFLOW_ENGINE,
          "[FailureAlerts] Could not queue the launch notice",
          error,
          { organization_id: workflow.organizationId }
        );
      }
    );
  }

  const policy = await loadEffectivePolicy(workflow.organizationId, workflowId);
  const orgPause = activePause(policy.orgPausedUntil, now);
  const window = Math.max(
    MIN_STREAK_WINDOW,
    policy.threshold * STREAK_WINDOW_MULTIPLIER
  );
  const runs = await loadStreakRuns(workflowId, window, policy.counted);
  const summary = summarizeStreak(
    runs,
    policy.countingSince,
    window,
    policy.counted
  );
  // Platform-side failures may alert, but never turn a workflow off.
  const turnOff = summarizeStreak(
    runs,
    policy.countingSince,
    window,
    policy.counted,
    { skipPlatformSide: true }
  );
  type Streak = ReturnType<typeof summarizeStreak>;
  const reachesDisable = (streak: Streak): boolean =>
    streak.failures >= policy.threshold ||
    streak.outOfFunds >= OUT_OF_FUNDS_THRESHOLD;

  // A late schedule's incident ends with any run that started; failures then count as usual.
  if (open?.openedBy === "missed") {
    const ranAgain = await latestRunSince(
      workflowId,
      open.firstFailedAt,
      "started"
    );
    if (ranAgain) {
      await closeIncident({
        incident: open,
        reason: "ran",
        resolvingExecutionId: ranAgain.id,
        notifyRecovery: policy.notifyRecovery,
        now,
        stats,
        recoveryContext: ranContext(ranAgain),
      });
      // Now closed: the run that ended it may itself start a failing streak.
      return await evaluateWorkflow(workflowId, now, opened, stats);
    }
    return null;
  }

  if (open?.openedBy === "refused") {
    if (
      await followRefused(open, policy.notifyRecovery && !orgPause, now, stats)
    ) {
      return await evaluateWorkflow(workflowId, now, opened, stats);
    }
    return null;
  }

  if (open?.openedBy === "not_landing") {
    const landingRuns = await loadStreakRuns(
      workflowId,
      window,
      policy.counted,
      { notLanded: true }
    );
    if (
      await followNotLanding(
        open,
        landingRuns,
        policy,
        policy.notifyRecovery && !orgPause,
        now,
        stats
      )
    ) {
      // Now closed: the run that ended it may itself start a failing streak.
      return await evaluateWorkflow(workflowId, now, opened, stats);
    }
    // Failed runs under a newer miss still count: a failure streak that would alert takes over.
    const failing = failureTakesOver(
      policy,
      summary,
      reachesDisable(turnOff),
      now,
      orgPause
    );
    if (failing === "take-over") {
      await closeIncident({
        incident: open,
        reason: "ran",
        resolvingExecutionId: summary.lastFailedRunId,
        // The failure alert says it all: no recovery for the miss.
        notifyRecovery: false,
        now,
        stats,
      });
      return await evaluateWorkflow(workflowId, now, opened, stats);
    }
    return failing;
  }

  // A failure inside the recovery hold continues that incident: no new alert or page.
  if (!open && summary.firstFailedAt) {
    open = await reopenRecovered(workflowId, summary.firstFailedAt, now);
    if (open) {
      await withdrawFailedInsteadRecoveries(workflowId, now);
    }
  }

  // It works again: the pause ends, and everyone hears what it hid.
  if (policy.workflowPauseUntilSuccess && summary.latestSuccessRunId) {
    await endPauseBecauseItWorks(workflowId, summary.latestSuccessRunId, now);
  }

  if (open && summary.failures > 0 && summary.lastFailedAt) {
    await db
      .update(workflowFailureIncidents)
      .set({
        failureCount: Math.max(open.failureCount, summary.failures),
        lastFailedAt: summary.lastFailedAt,
        lastFailedExecutionId: summary.lastFailedRunId,
        lastError: summary.lastError,
      })
      .where(eq(workflowFailureIncidents.id, open.id));
  }

  // Disable box ticked after the alert, re-enabled and still failing, or out of
  // funds after a time-rule alert (runs since it was last turned off count).
  if (open && policy.disableWorkflow) {
    const since = open.workflowDisabledAt;
    // Runs since it was last turned off; the window also holds platform-side rows, so it can only undercount.
    const streak = since
      ? summarizeStreak(runs, since, window, policy.counted, {
          skipPlatformSide: true,
        })
      : turnOff;
    const outOfFunds = streak.outOfFunds >= OUT_OF_FUNDS_THRESHOLD;
    if (reachesDisable(streak)) {
      stats.messagesQueued += await disableForOpenIncident({
        workflow,
        incident: open,
        policy,
        failures: streak.failures,
        again: since !== null,
        outOfFunds,
        now,
        holdUntil: orgPause ?? undefined,
      });
      return null;
    }
  }

  const decision = decide({
    summary,
    threshold: policy.threshold,
    timeLimitMinutes: policy.timeLimitMinutes,
    hasOpenIncident: open !== null,
    now,
  });

  // Refused runs, where the missed-run scan does not look: not on a schedule.
  const refusedRecheck =
    open ||
    decision.kind === "open" ||
    workflowTriggerType(workflow.nodes) === WorkflowTriggerEnum.SCHEDULE
      ? null
      : await openIfRefused(workflow, policy, now, opened, stats);
  // Bundles that keep missing: only where bundles are on, and while no other
  // incident is open or opening.
  const landingRecheck =
    open ||
    decision.kind === "open" ||
    !isBundleSendEnabledForOrg(workflow.organizationId)
      ? null
      : await openIfNotLanding(
          workflow,
          policy,
          await loadStreakRuns(workflowId, window, policy.counted, {
            notLanded: true,
          }),
          now,
          opened,
          stats
        );
  if (decision.kind === "recheck") {
    return earliest(refusedRecheck, landingRecheck, decision.at);
  }
  if (decision.kind === "resolve" && open) {
    await closeIncident({
      incident: open,
      reason: "success",
      resolvingExecutionId: summary.latestSuccessRunId,
      notifyRecovery: policy.notifyRecovery && !orgPause,
      now,
      stats,
    });
    return null;
  }
  if (decision.kind !== "open") {
    return earliest(refusedRecheck, landingRecheck);
  }
  // Only the count and out-of-funds rules turn a workflow off; the time rule only tells.
  const disables =
    policy.disableWorkflow && decision.by !== "time" && reachesDisable(turnOff);
  // An org pause holds alerts but still turns the workflow off (it may spend gas).
  if (orgPause && !disables) {
    return orgPause;
  }
  // A workflow pause never hides turning it off: doing that silently is worse.
  if (isWorkflowAlertsPaused(policy, now) && !disables) {
    // Alerts start again if it is still failing when the pause ends.
    return policy.workflowPausedUntil;
  }
  if (!(summary.firstFailedAt && summary.lastFailedAt)) {
    return null;
  }

  const { firstFailedAt, lastFailedAt } = summary;
  // One transaction, so the incident never exists without turning it off.
  const result = await db.transaction(async (tx: Tx) => {
    const [row] = await tx
      .insert(workflowFailureIncidents)
      .values({
        organizationId: workflow.organizationId,
        workflowId,
        openedBy: decision.by,
        threshold: policy.threshold,
        failureCount: summary.failures,
        firstFailedAt,
        lastFailedAt,
        lastFailedExecutionId: summary.lastFailedRunId,
        openingExecutionId: summary.lastFailedRunId,
        lastError: summary.lastError,
        lastNotifiedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: workflowFailureIncidents.id });
    if (!row) {
      return null;
    }
    const disabled =
      disables && (await turnOffForIncident(tx, workflowId, row.id, now));
    return { id: row.id, disabled };
  });
  if (result) {
    stats.incidentsOpened += 1;
    await withdrawFailedInsteadRecoveries(workflowId, now);
    if (result.disabled) {
      // The failures that turned it off: platform-side ones never do.
      await recordDisable(workflow, result.id, turnOff.failures);
    }
    opened.push({
      id: result.id,
      organizationId: workflow.organizationId,
      workflowId,
      workflowDisabled: result.disabled,
      holdUntil: orgPause ?? undefined,
    });
  }
  return null;
}

/** Queue rows and mark the incidents alerted, all or nothing. */
async function queueAndMark(
  organizationId: string,
  rows: DeliveryInsert[],
  incidentIds: string[],
  now: Date
): Promise<number> {
  return await db.transaction(async (tx: Tx) => {
    // The pause may have changed since it was read: held rows follow its end as it is now.
    await lockOrgSettings(tx, organizationId);
    const [settings] = await tx
      .select({ pausedUntil: orgFailureAlertSettings.pausedUntil })
      .from(orgFailureAlertSettings)
      .where(eq(orgFailureAlertSettings.organizationId, organizationId));
    const holdEnd = (
      activePause(settings?.pausedUntil ?? null, now) ?? now
    ).getTime();
    for (const row of rows) {
      const due = row.nextAttemptAt?.getTime() ?? now.getTime();
      const shift = due > now.getTime() ? holdEnd - due : 0;
      if (shift !== 0 && row.nextAttemptAt) {
        row.nextAttemptAt = new Date(due + shift);
        row.backupAt = row.backupAt
          ? new Date(row.backupAt.getTime() + shift)
          : row.backupAt;
      }
    }
    const queued = await insertDeliveries(rows, tx);
    await tx
      .update(workflowFailureIncidents)
      .set({ alertQueuedAt: now })
      .where(inArray(workflowFailureIncidents.id, incidentIds));
    return queued;
  });
}

/** 3+ alerts in one org usually share a cause: group email/chat, keep PagerDuty per workflow. */
async function queueAlerts(
  opened: OpenedIncident[],
  now: Date,
  stats: EvaluationStats
): Promise<void> {
  const byOrg = new Map<string, OpenedIncident[]>();
  for (const incident of opened) {
    const list = byOrg.get(incident.organizationId) ?? [];
    list.push(incident);
    byOrg.set(incident.organizationId, list);
  }

  for (const [organizationId, incidents] of byOrg) {
    try {
      const members = await loadOrgMembers(organizationId);
      const rows: DeliveryInsert[] = [];
      const policies = new Map<string, EffectivePolicy>();
      for (const incident of incidents) {
        policies.set(
          incident.id,
          await loadEffectivePolicy(organizationId, incident.workflowId)
        );
      }
      // Only org-following failures group; held alerts (org pause) go out later.
      const groupable = incidents.filter(
        (i) => !(policies.get(i.id)?.customRouting || i.holdUntil || i.refused)
      );
      const grouped = groupable.length >= GROUP_ALERTS_FROM ? groupable : [];
      if (grouped.length > 0) {
        const org = await loadOrgPolicy(organizationId);
        const orgChannels = await loadChannels(organizationId, null);
        rows.push(
          ...buildMessageRows({
            scope: groupScope(grouped[0].id),
            organizationId,
            incidentId: null,
            kind: "alert",
            sequence: 0,
            emails: resolveRecipientEmails(org.recipientUserIds, members),
            channels: orgChannels,
            includePagerDuty: false,
            context: { incidentIds: grouped.map((i) => i.id) },
            now,
          })
        );
        for (const incident of grouped) {
          const policy = policies.get(incident.id);
          rows.push(
            ...buildMessageRows({
              scope: incidentScope(incident.id),
              organizationId,
              incidentId: incident.id,
              kind: "alert",
              sequence: 0,
              emails: [],
              channels: (policy?.channels ?? []).filter(
                (c) => c.kind === "pagerduty"
              ),
              includePagerDuty: true,
              context: { group: groupScope(grouped[0].id) },
              now,
            }).filter((row) => row.channel === "pagerduty")
          );
        }
      }
      for (const incident of incidents) {
        const policy = policies.get(incident.id);
        if (grouped.includes(incident) || !policy) {
          continue;
        }
        rows.push(
          ...rowsForPolicy(
            policy,
            members,
            organizationId,
            incident.id,
            "alert",
            0,
            incident.holdUntil ?? now,
            incident.workflowDisabled ? { workflowDisabled: true } : undefined
          )
        );
      }
      stats.messagesQueued += await queueAndMark(
        organizationId,
        rows,
        incidents.map((i) => i.id),
        now
      );
    } catch (error) {
      logSystemError(
        ErrorCategory.WORKFLOW_ENGINE,
        "[FailureAlerts] Could not queue alerts; they will be re-queued",
        error,
        { organization_id: organizationId }
      );
    }
  }
}

/** Open incidents whose alert never got queued, from a crash in between. */
export async function requeueLostAlerts(
  now: Date,
  stats: EvaluationStats
): Promise<void> {
  const lost = await db
    .select({
      id: workflowFailureIncidents.id,
      organizationId: workflowFailureIncidents.organizationId,
      workflowId: workflowFailureIncidents.workflowId,
      openedBy: workflowFailureIncidents.openedBy,
      lastFailedExecutionId: workflowFailureIncidents.lastFailedExecutionId,
    })
    .from(workflowFailureIncidents)
    .where(
      and(
        isNull(workflowFailureIncidents.resolvedAt),
        isNull(workflowFailureIncidents.alertQueuedAt),
        lt(
          workflowFailureIncidents.openedAt,
          new Date(now.getTime() - ALERT_REQUEUE_AFTER_MS)
        )
      )
    )
    // Stable order, so overlapping cycles produce the same group dedup key.
    .orderBy(workflowFailureIncidents.id)
    .limit(100);
  const enabled: OpenedIncident[] = [];
  const pauses = new Map<string, Date | null>();
  for (const incident of lost) {
    if (!isFailureAlertsEnabledForOrg(incident.organizationId)) {
      continue;
    }
    if (!pauses.has(incident.organizationId)) {
      const org = await loadOrgPolicy(incident.organizationId);
      pauses.set(incident.organizationId, activePause(org.pausedUntil, now));
    }
    // Held like any alert during an org pause.
    enabled.push({
      id: incident.id,
      organizationId: incident.organizationId,
      workflowId: incident.workflowId,
      holdUntil: pauses.get(incident.organizationId) ?? undefined,
      refused: isRefusedIncident(incident),
    });
  }
  if (enabled.length > 0) {
    await queueAlerts(enabled, now, stats);
  }
}

/** Close incidents of disabled, deleted or manual workflows: no run ever queues them. */
export async function closeInactiveIncidents(
  now: Date,
  stats: EvaluationStats
): Promise<void> {
  const open = await db
    .select({
      incident: workflowFailureIncidents,
      enabled: workflows.enabled,
      deletedAt: workflows.deletedAt,
      deactivatedAt: workflows.deactivatedAt,
      nodes: workflows.nodes,
      name: workflows.name,
      orgDeactivatedAt: organization.deactivatedAt,
      orgHaltedAt: organization.haltedAt,
    })
    .from(workflowFailureIncidents)
    .innerJoin(workflows, eq(workflows.id, workflowFailureIncidents.workflowId))
    .leftJoin(organization, eq(organization.id, workflows.organizationId))
    .where(
      and(
        isNull(workflowFailureIncidents.resolvedAt),
        // Filter in SQL so a wide outage cannot crowd them out; heldWhileDisabled stays open.
        sql`((${workflows.enabled} = false AND NOT ${heldSql()})
          OR ${workflows.deletedAt} IS NOT NULL
          OR ${workflows.deactivatedAt} IS NOT NULL
          OR (${organization.deactivatedAt} IS NOT NULL AND NOT ${heldSql()})
          OR NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(${workflows.nodes}) = 'array'
                THEN ${workflows.nodes} ELSE '[]'::jsonb END
            ) AS node
            WHERE node->'data'->>'type' = 'trigger'
              AND node->'data'->'config'->>'triggerType' IN (${sql.join(
                AUTOMATIC_TRIGGERS.map((trigger) => sql`${trigger}`),
                sql`, `
              )})
          ))`
      )
    )
    .orderBy(workflowFailureIncidents.openedAt)
    .limit(500);

  for (const row of open) {
    const workflow = {
      id: row.incident.workflowId,
      name: row.name,
      organizationId: row.incident.organizationId,
      enabled: row.enabled,
      deletedAt: row.deletedAt,
      deactivatedAt: row.deactivatedAt,
      nodes: row.nodes,
      orgDeactivatedAt: row.orgDeactivatedAt,
      orgHaltedAt: row.orgHaltedAt,
    };
    const reason = inactiveResolution(workflow, workflowTriggerType(row.nodes));
    if (!reason || heldWhileDisabled(row.incident, workflow, reason)) {
      continue;
    }
    try {
      await closeIncident({
        incident: row.incident,
        reason,
        resolvingExecutionId: null,
        notifyRecovery: false,
        now,
        stats,
      });
    } catch (error) {
      logSystemError(
        ErrorCategory.WORKFLOW_ENGINE,
        "[FailureAlerts] Could not close an incident of an inactive workflow",
        error,
        { incident_id: row.incident.id }
      );
    }
  }
}

/** A refused incident stops reminding once nothing has been refused for REFUSALS_STOPPED_MS. */
function refusalsStopped(incident: IncidentRow, now: Date): boolean {
  return (
    incident.openedBy === "refused" &&
    now.getTime() - incident.lastFailedAt.getTime() >= REFUSALS_STOPPED_MS
  );
}

/** Daily reminders; compare-and-set on the count so only one evaluator sends. */
export async function queueReminders(
  now: Date,
  stats: EvaluationStats
): Promise<void> {
  const due = await openIncidentsNotifiedBy(
    new Date(now.getTime() - REMINDER_INTERVAL_MS)
  );
  const owed = await owedByOrg(due, now, true);

  // An org with an org-rule reminder due takes its other org-rule reminders due within half a
  // day along, but only when that makes a shared message; nothing goes out early on its own.
  const groupingOrgs = [...owed]
    .filter(([, list]) => list.some(canGroup))
    .map(([organizationId]) => organizationId);
  // Only rows not yet due, so the due ones do not use up the limit.
  const early = await openIncidentsNotifiedBy(
    new Date(now.getTime() - REMINDER_INTERVAL_MS + DIGEST_PULL_IN_MS),
    groupingOrgs,
    new Date(now.getTime() - REMINDER_INTERVAL_MS)
  );
  const earlyOwed = await owedByOrg(early, now, false);

  for (const [organizationId, list] of owed) {
    let members: OrgMember[];
    try {
      members = await loadOrgMembers(organizationId);
    } catch (error) {
      logSystemError(
        ErrorCategory.WORKFLOW_ENGINE,
        "[FailureAlerts] Could not queue reminders",
        error,
        { organization_id: organizationId }
      );
      continue;
    }
    const groupable = [
      ...list.filter(canGroup),
      ...(earlyOwed.get(organizationId) ?? []).filter(canGroup),
    ];
    let grouped = groupable.length >= GROUP_ALERTS_FROM ? groupable : [];
    if (grouped.length > 0) {
      try {
        if (
          !(await queueGroupedReminder(
            organizationId,
            grouped,
            members,
            now,
            stats
          ))
        ) {
          // Another worker took most of the group: the due ones go out one by one.
          grouped = [];
        }
      } catch (error) {
        grouped = [];
        logSystemError(
          ErrorCategory.WORKFLOW_ENGINE,
          "[FailureAlerts] Could not queue a grouped reminder",
          error,
          { organization_id: organizationId }
        );
      }
    }
    const groupedIds = new Set(grouped.map((g) => g.incident.id));
    for (const { incident, policy } of list) {
      if (groupedIds.has(incident.id)) {
        continue;
      }
      try {
        await queueOneReminder(incident, policy, members, now, stats);
      } catch (error) {
        logSystemError(
          ErrorCategory.WORKFLOW_ENGINE,
          "[FailureAlerts] Could not queue a reminder",
          error,
          { incident_id: incident.id }
        );
      }
    }
  }
}

/** Org-rule workflows still failing can share a message; their own rules or refusals cannot. */
function canGroup({ incident, policy }: OwedReminder): boolean {
  return !(policy.customRouting || isRefusedIncident(incident));
}

type OwedReminder = {
  incident: typeof workflowFailureIncidents.$inferSelect;
  policy: EffectivePolicy;
};

/** Open incidents last notified at or before `before` (and after `after`, when given), oldest first. */
async function openIncidentsNotifiedBy(
  before: Date,
  orgIds?: string[],
  after?: Date
) {
  if (orgIds?.length === 0) {
    return [];
  }
  return await db
    .select({
      incident: workflowFailureIncidents,
      enabled: workflows.enabled,
      deletedAt: workflows.deletedAt,
      deactivatedAt: workflows.deactivatedAt,
      nodes: workflows.nodes,
      orgDeactivatedAt: organization.deactivatedAt,
      orgHaltedAt: organization.haltedAt,
    })
    .from(workflowFailureIncidents)
    .innerJoin(workflows, eq(workflows.id, workflowFailureIncidents.workflowId))
    .leftJoin(organization, eq(organization.id, workflows.organizationId))
    .where(
      and(
        isNull(workflowFailureIncidents.resolvedAt),
        isNotNull(workflowFailureIncidents.alertQueuedAt),
        lte(workflowFailureIncidents.lastNotifiedAt, before),
        after ? gt(workflowFailureIncidents.lastNotifiedAt, after) : undefined,
        lt(workflowFailureIncidents.reminderCount, MAX_REMINDERS),
        orgIds
          ? inArray(workflowFailureIncidents.organizationId, orgIds)
          : undefined
      )
    )
    .orderBy(workflowFailureIncidents.lastNotifiedAt)
    .limit(100);
}

/**
 * The reminders owed now, by org: a workflow its incident turned off, or one that cannot run, is not
 * "still failing". With `settle`, one not owed has its clock moved so it stops crowding the due list.
 */
async function owedByOrg(
  rows: Awaited<ReturnType<typeof openIncidentsNotifiedBy>>,
  now: Date,
  settle: boolean
): Promise<Map<string, OwedReminder[]>> {
  const owed = new Map<string, OwedReminder[]>();
  for (const { incident, ...workflow } of rows) {
    try {
      const policy = isFailureAlertsEnabledForOrg(incident.organizationId)
        ? await loadEffectivePolicy(
            incident.organizationId,
            incident.workflowId
          )
        : null;
      if (
        !policy?.remindDaily ||
        isWorkflowAlertsPaused(policy, now) ||
        isHeld(incident) ||
        workflow.orgHaltedAt ||
        inactiveResolution(workflow, workflowTriggerType(workflow.nodes)) ||
        activePause(policy.orgPausedUntil, now) ||
        refusalsStopped(incident, now)
      ) {
        if (settle) {
          await db
            .update(workflowFailureIncidents)
            .set({ lastNotifiedAt: now })
            .where(eq(workflowFailureIncidents.id, incident.id));
        }
        continue;
      }
      const list = owed.get(incident.organizationId) ?? [];
      list.push({ incident, policy });
      owed.set(incident.organizationId, list);
    } catch (error) {
      logSystemError(
        ErrorCategory.WORKFLOW_ENGINE,
        "[FailureAlerts] Could not queue a reminder",
        error,
        { incident_id: incident.id }
      );
    }
  }
  return owed;
}

/** Claims one reminder (compare-and-set on its count) inside `tx`; false if another worker took it. */
async function claimReminder(
  tx: Tx,
  incident: typeof workflowFailureIncidents.$inferSelect,
  now: Date
): Promise<boolean> {
  const claimed = await tx
    .update(workflowFailureIncidents)
    .set({ reminderCount: incident.reminderCount + 1, lastNotifiedAt: now })
    .where(
      and(
        eq(workflowFailureIncidents.id, incident.id),
        eq(workflowFailureIncidents.reminderCount, incident.reminderCount),
        // Closed since it was read: no "still failing" after its recovery.
        isNull(workflowFailureIncidents.resolvedAt)
      )
    )
    .returning({ id: workflowFailureIncidents.id });
  return claimed.length > 0;
}

async function queueOneReminder(
  incident: typeof workflowFailureIncidents.$inferSelect,
  policy: EffectivePolicy,
  members: OrgMember[],
  now: Date,
  stats: EvaluationStats
): Promise<void> {
  const sequence = incident.reminderCount + 1;
  // Claim and rows together, so a failed insert never uses up a reminder.
  const queued = await db.transaction(async (tx: Tx) => {
    if (!(await claimReminder(tx, incident, now))) {
      return null;
    }
    return await insertDeliveries(
      rowsForPolicy(
        policy,
        members,
        incident.organizationId,
        incident.id,
        "reminder",
        sequence,
        now
      ),
      tx
    );
  });
  if (queued !== null) {
    stats.messagesQueued += queued;
    stats.remindersQueued += 1;
  }
}

/**
 * One daily reminder listing every org-rule workflow still failing; PagerDuty gets none, as before.
 * False, with nothing claimed, when fewer than GROUP_ALERTS_FROM could be claimed.
 */
async function queueGroupedReminder(
  organizationId: string,
  owed: OwedReminder[],
  members: OrgMember[],
  now: Date,
  stats: EvaluationStats
): Promise<boolean> {
  const org = await loadOrgPolicy(organizationId);
  const channels = await loadChannels(organizationId, null);
  // One lock order for every worker, so two cycles never deadlock on the same group.
  const ordered = [...owed].sort((a, b) =>
    a.incident.id.localeCompare(b.incident.id)
  );
  try {
    await db.transaction(async (tx: Tx) => {
      const claimed: OwedReminder[] = [];
      for (const owedOne of ordered) {
        if (await claimReminder(tx, owedOne.incident, now)) {
          claimed.push(owedOne);
        }
      }
      const [first] = claimed;
      if (!first || claimed.length < GROUP_ALERTS_FROM) {
        // Gives every claim back, early ones included.
        throw new TooFewToGroup();
      }
      stats.messagesQueued += await insertDeliveries(
        buildMessageRows({
          scope: groupScope(first.incident.id),
          organizationId,
          incidentId: null,
          kind: "reminder",
          // Unique per day: the first incident's new count.
          sequence: first.incident.reminderCount + 1,
          emails: resolveRecipientEmails(org.recipientUserIds, members),
          channels,
          includePagerDuty: false,
          context: { incidentIds: claimed.map((c) => c.incident.id) },
          now,
        }),
        tx
      );
      stats.remindersQueued += claimed.length;
    });
  } catch (error) {
    if (error instanceof TooFewToGroup) {
      return false;
    }
    throw error;
  }
  return true;
}

class TooFewToGroup extends Error {}

/** One-time launch notice of already-failing workflows; claim and rows commit together. */
async function queueLaunchNotice(
  organizationId: string,
  now: Date,
  stats: EvaluationStats
): Promise<void> {
  // The scan below is heavy: a few orgs per cycle, the rest next time.
  const cycle = cycleState(stats);
  if (cycle.launchScans >= LAUNCH_SCANS_PER_CYCLE) {
    return;
  }
  const [settings] = await db
    .select({ sentAt: orgFailureAlertSettings.launchNoticeSentAt })
    .from(orgFailureAlertSettings)
    .where(eq(orgFailureAlertSettings.organizationId, organizationId));
  if (!settings || settings.sentAt) {
    return;
  }
  cycle.launchScans += 1;
  // Read outside the transaction, so the settings row is not locked during the scan.
  const rows = await launchNoticeRows(organizationId, now);
  stats.messagesQueued += await db.transaction(async (tx: Tx) => {
    const claimed = await tx
      .update(orgFailureAlertSettings)
      .set({ launchNoticeSentAt: now })
      .where(
        and(
          eq(orgFailureAlertSettings.organizationId, organizationId),
          isNull(orgFailureAlertSettings.launchNoticeSentAt)
        )
      )
      .returning({ organizationId: orgFailureAlertSettings.organizationId });
    return claimed.length === 0 ? 0 : await insertDeliveries(rows, tx);
  });
}

async function launchNoticeRows(
  organizationId: string,
  now: Date
): Promise<DeliveryInsert[]> {
  const [earlier] = await db
    .select({ id: workflowExecutions.id })
    .from(workflowExecutions)
    .where(
      and(
        eq(workflowExecutions.organizationId, organizationId),
        lt(workflowExecutions.startedAt, new Date(now.getTime() - 60_000))
      )
    )
    .limit(1);
  if (!earlier) {
    return [];
  }

  const failingNow = await findFailingWorkflows(organizationId);
  const owners = resolveRecipientEmails(
    null,
    await loadOrgMembers(organizationId)
  );
  return owners.map((email) => ({
    scope: `launch:${organizationId}`,
    organizationId,
    incidentId: null,
    kind: "launch_notice" as const,
    sequence: 0,
    channel: "email" as const,
    recipient: email,
    nextAttemptAt: now,
    context: { failingNow },
  }));
}

const LAUNCH_SCAN_LIMIT = 200;

async function findFailingWorkflows(organizationId: string): Promise<
  {
    id: string;
    name: string;
    triggerLabel: string;
    failureCount: number;
  }[]
> {
  const candidates = await db
    .select({ id: workflows.id, name: workflows.name, nodes: workflows.nodes })
    .from(workflows)
    .where(
      and(
        eq(workflows.organizationId, organizationId),
        eq(workflows.enabled, true),
        isNull(workflows.deletedAt),
        isNull(workflows.deactivatedAt)
      )
    )
    .limit(LAUNCH_SCAN_LIMIT);

  // A hint at launch: the org's kinds and default threshold, not each workflow's own rules.
  const { counted } = await loadOrgPolicy(organizationId);
  const failing: {
    id: string;
    name: string;
    triggerLabel: string;
    failureCount: number;
  }[] = [];
  for (const candidate of candidates) {
    const trigger = workflowTriggerType(candidate.nodes);
    if (!(trigger && runsOnItsOwn(trigger))) {
      continue;
    }
    const runs = await loadStreakRuns(
      candidate.id,
      DEFAULT_THRESHOLD * STREAK_WINDOW_MULTIPLIER,
      counted
    );
    const summary = summarizeStreak(runs, null, runs.length + 1, counted);
    if (summary.failures >= DEFAULT_THRESHOLD) {
      failing.push({
        id: candidate.id,
        name: candidate.name,
        triggerLabel: trigger,
        failureCount: summary.failures,
      });
    }
  }
  return failing;
}

/** Where the missed-run scan stopped; per pod, so a restart or another pod only rescans from the top. */
let missedScanCursor: string | null = null;
/** A scheduler outage is ours: customers hear only once it lasts this long. */
const PLATFORM_HOLD_MS = 30 * 60 * 1000;
type Refusal = {
  id: string;
  error: string | null;
  /** Its newest refusal (an hourly row's completedAt). */
  refusedAt: Date;
};

/** Each workflow's newest refused run since `since`. */
async function latestRefusals(
  workflowIds: string[],
  since: Date
): Promise<Map<string, Refusal>> {
  if (workflowIds.length === 0) {
    return new Map();
  }
  const refusedAt = sql`coalesce(${workflowExecutions.completedAt}, ${workflowExecutions.startedAt})`;
  const rows = await db
    .selectDistinctOn([workflowExecutions.workflowId], {
      workflowId: workflowExecutions.workflowId,
      id: workflowExecutions.id,
      error: workflowExecutions.error,
      refusedAt: refusedAt.mapWith(workflowExecutions.startedAt),
    })
    .from(workflowExecutions)
    .where(
      and(
        inArray(workflowExecutions.workflowId, workflowIds),
        sql`${refusedAt} >= ${sql.param(since, workflowExecutions.startedAt)}`,
        // Index bound: a row's newest refusal is under an hour after its start.
        gte(workflowExecutions.startedAt, beforeBucket(since)),
        isNull(workflowExecutions.deletedAt),
        REFUSED_RUN_SQL,
        // A skip with no category (previous run still running, expired signal) is not a refusal.
        isNotNull(workflowExecutions.errorCategory)
      )
    )
    .orderBy(workflowExecutions.workflowId, desc(refusedAt));
  return new Map(rows.map((row) => [row.workflowId, row]));
}

/** Refused recently, at or after the run it missed and after its last real run: not our scheduler. */
function refusalFor(
  refusals: Map<string, Refusal>,
  row: { workflowId: string; lastStartedAt: Date | null },
  dueAt: Date,
  now: Date
): Refusal | null {
  const refusal = refusals.get(row.workflowId);
  if (
    !refusal ||
    refusal.refusedAt.getTime() < dueAt.getTime() - REFUSAL_RECENT_MS ||
    refusal.refusedAt.getTime() < now.getTime() - REFUSAL_RECENT_MS ||
    (row.lastStartedAt && refusal.refusedAt <= row.lastStartedAt)
  ) {
    return null;
  }
  return refusal;
}

/** Open "not running" incidents take the newest refusal as their reason (a plain one becomes refused). */
async function refreshMissedRefusals(now: Date): Promise<void> {
  const open = await db
    .select({
      id: workflowFailureIncidents.id,
      workflowId: workflowFailureIncidents.workflowId,
      firstFailedAt: workflowFailureIncidents.firstFailedAt,
      lastFailedExecutionId: workflowFailureIncidents.lastFailedExecutionId,
    })
    .from(workflowFailureIncidents)
    .where(
      and(
        isNull(workflowFailureIncidents.resolvedAt),
        eq(workflowFailureIncidents.openedBy, "missed")
      )
    )
    .limit(MISSED_SCAN_LIMIT);
  const refusals = await latestRefusals(
    open.map((row) => row.workflowId),
    new Date(now.getTime() - REFUSAL_RECENT_MS)
  );
  for (const incident of open) {
    const refusal = refusalFor(
      refusals,
      { workflowId: incident.workflowId, lastStartedAt: null },
      incident.firstFailedAt,
      now
    );
    if (!refusal || refusal.id === incident.lastFailedExecutionId) {
      continue;
    }
    await db
      .update(workflowFailureIncidents)
      .set({
        lastFailedExecutionId: refusal.id,
        lastError: refusal.error ?? "",
      })
      .where(
        and(
          eq(workflowFailureIncidents.id, incident.id),
          isNull(workflowFailureIncidents.resolvedAt)
        )
      );
  }
}

/** Missed slots older than this are not reported; also how long a reported key is remembered. */
const NO_RUN_ROW_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const NO_RUN_ROW_REPORTED_MAX = 10_000;
/** Above this many slots in one cycle, one error with samples instead of one per slot. */
const NO_RUN_ROW_EACH_MAX = 20;
const NO_RUN_ROW_SAMPLES = 5;
/** Dispatch keys already reported, with their due time; per pod, so each pod reports a key at most once. */
const reportedNoRunRow = new Map<string, number>();

/** How long after its slot a dispatch may still record a refusal (a catch-up after a leader change). */
const LATE_DISPATCH_ALLOWANCE_MS = 5 * 60 * 1000;

type MissedSlot = Parameters<typeof nextDueAfter>[0] & {
  scheduleId: string;
  workflowId: string;
  dueAt: Date;
};

/** The keys of these slots that a run row carries, or that a refused run's hourly row covers. */
async function accountedSlots(
  slots: Map<string, MissedSlot>
): Promise<Set<string>> {
  const tolerance = DISPATCH_TOLERANCE_MS / 1000;
  const values = sql.join(
    [...slots].map(([key, slot]) => {
      const due = slot.dueAt.getTime();
      const from = beforeBucket(new Date(due - DISPATCH_TOLERANCE_MS));
      // Before the next slot, so a refusal of that one never covers this one.
      const until = new Date(
        Math.min(
          due + LATE_DISPATCH_ALLOWANCE_MS,
          nextDueAfter(slot, slot.dueAt)?.getTime() ?? Number.POSITIVE_INFINITY
        )
      );
      return sql`(${key}::text, ${slot.workflowId}::text, ${slot.dueAt.toISOString()}::timestamp, ${from.toISOString()}::timestamp, ${until.toISOString()}::timestamp)`;
    }),
    sql`, `
  );
  // Refused rows as latestRefusals reads them; one spans its first to its newest refusal.
  const rows = await db.execute<{ key: string }>(sql`SELECT slot.key
    FROM (VALUES ${values}) AS slot(key, workflow_id, due_at, bucket_from, until)
    WHERE EXISTS (SELECT 1 FROM ${workflowExecutions}
        WHERE ${workflowExecutions.dispatchKey} = slot.key)
      OR EXISTS (SELECT 1 FROM ${workflowExecutions}
        WHERE ${workflowExecutions.workflowId} = slot.workflow_id
          AND ${workflowExecutions.startedAt} >= slot.bucket_from
          AND ${workflowExecutions.startedAt} < slot.until
          AND coalesce(${workflowExecutions.completedAt}, ${workflowExecutions.startedAt})
            >= slot.due_at - make_interval(secs => ${tolerance})
          AND ${workflowExecutions.deletedAt} IS NULL
          AND ${REFUSED_RUN_SQL}
          AND ${workflowExecutions.errorCategory} IS NOT NULL)`);
  return new Set([...rows].map((row) => row.key));
}

/** Tells our team, once per pod, of each missed slot in any org whose dispatch key no run row carries. */
async function reportSlotsWithoutRunRow(
  rows: MissedSlot[],
  now: Date
): Promise<void> {
  const since = now.getTime() - NO_RUN_ROW_LOOKBACK_MS;
  for (const [key, dueAt] of reportedNoRunRow) {
    if (dueAt < since) {
      reportedNoRunRow.delete(key);
    }
  }
  const slots = new Map<string, MissedSlot>();
  for (const row of rows) {
    const key = scheduleDispatchKey(row.scheduleId, row.dueAt);
    if (row.dueAt.getTime() >= since && !reportedNoRunRow.has(key)) {
      slots.set(key, row);
    }
  }
  if (slots.size === 0) {
    return;
  }
  let accounted: Set<string>;
  try {
    accounted = await accountedSlots(slots);
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[FailureAlerts] Could not look up run rows for missed slots",
      error
    );
    return;
  }
  const missing = [...slots].filter(([key]) => !accounted.has(key));
  for (const [key, slot] of missing) {
    if (reportedNoRunRow.size >= NO_RUN_ROW_REPORTED_MAX) {
      const [oldest] = reportedNoRunRow.keys();
      if (oldest !== undefined) {
        reportedNoRunRow.delete(oldest);
      }
    }
    reportedNoRunRow.set(key, slot.dueAt.getTime());
  }
  if (missing.length > NO_RUN_ROW_EACH_MAX) {
    logSystemError(
      ErrorCategory.WORKFLOW_ENGINE,
      "[FailureAlerts] Many missed scheduled runs have no run row for their slot",
      new Error(`${missing.length} slots with no run row`),
      {
        slots: String(missing.length),
        sample: missing
          .slice(0, NO_RUN_ROW_SAMPLES)
          .map(([key]) => key)
          .join(" "),
      }
    );
    return;
  }
  for (const [key, slot] of missing) {
    logSystemError(
      ErrorCategory.WORKFLOW_ENGINE,
      "[FailureAlerts] A missed scheduled run has no run row for its slot",
      new Error(`no run row for ${key}`),
      {
        workflow_id: slot.workflowId,
        schedule_id: slot.scheduleId,
        due_at: slot.dueAt.toISOString(),
      }
    );
  }
}

/** Schedules past due plus grace with no run since; many at once pages our team. */
export async function checkMissedSchedules(
  now: Date,
  stats: EvaluationStats
): Promise<void> {
  const candidates = await db
    .select({
      scheduleId: workflowSchedules.id,
      workflowId: workflows.id,
      organizationId: workflows.organizationId,
      nodes: workflows.nodes,
      cronExpression: workflowSchedules.cronExpression,
      timezone: workflowSchedules.timezone,
      intervalSeconds: workflowSchedules.intervalSeconds,
      anchorAt: workflowSchedules.anchorAt,
      // Moved on create, re-enable, a cron/interval/timezone change, each run and org resume: no miss counts before it.
      scheduleSince:
        sql`greatest(${workflowSchedules.createdAt}, ${workflowSchedules.updatedAt})`.mapWith(
          workflowSchedules.updatedAt
        ),
      // Bounded: an older start changes neither missedDueAt (notBefore is later) nor refusalFor.
      lastStartedAt: sql`(SELECT max(${workflowExecutions.startedAt})
        FROM ${workflowExecutions}
        WHERE ${workflowExecutions.workflowId} = ${workflows.id}
          AND ${workflowExecutions.startedAt} >= least(
            greatest(${workflowSchedules.createdAt}, ${workflowSchedules.updatedAt})
              - make_interval(secs => ${DISPATCH_TOLERANCE_MS / 1000}),
            ${new Date(now.getTime() - REFUSAL_RECENT_MS).toISOString()}::timestamp)
          AND ${STARTED_RUN_SQL})`.mapWith(workflowExecutions.startedAt),
    })
    .from(workflowSchedules)
    .innerJoin(workflows, eq(workflows.id, workflowSchedules.workflowId))
    .innerJoin(organization, eq(organization.id, workflows.organizationId))
    .where(
      and(
        eq(workflowSchedules.enabled, true),
        workflowExecutableConditions(),
        missedScanCursor
          ? gt(workflowSchedules.id, missedScanCursor)
          : undefined,
        sql`NOT EXISTS (SELECT 1 FROM ${workflowExecutions}
          WHERE ${workflowExecutions.workflowId} = ${workflows.id}
            AND ${workflowExecutions.startedAt} >= ${ranRecentlyCutoff(now).toISOString()}
            AND ${STARTED_RUN_SQL})`,
        sql`NOT EXISTS (SELECT 1 FROM ${workflowFailureIncidents}
          WHERE ${workflowFailureIncidents.workflowId} = ${workflows.id}
            AND ${workflowFailureIncidents.resolvedAt} IS NULL)`
      )
    )
    .orderBy(workflowSchedules.id)
    .limit(MISSED_SCAN_LIMIT);
  missedScanCursor =
    candidates.length < MISSED_SCAN_LIMIT
      ? null
      : (candidates.at(-1)?.scheduleId ?? null);

  // Every org counts toward an outage; only rolled-out orgs hear about it.
  const dueAnywhere = candidates.flatMap((row) => {
    const dueAt =
      workflowTriggerType(row.nodes) === "Schedule"
        ? missedDueAt({
            schedule: row,
            lastStartedAt: row.lastStartedAt,
            notBefore: row.scheduleSince,
            now,
          })
        : null;
    return dueAt ? [{ ...row, dueAt }] : [];
  });
  // refusalFor drops anything older, whatever the due time.
  const refusals = await latestRefusals(
    dueAnywhere.map((row) => row.workflowId),
    new Date(now.getTime() - REFUSAL_RECENT_MS)
  );
  // Refused runs (a plan limit, unpaid) are not a scheduler outage.
  const lateAnywhere = dueAnywhere.filter(
    (row) => !refusalFor(refusals, row, row.dueAt, now)
  );
  stats.schedulesLate += lateAnywhere.length;
  const platformWide =
    lateAnywhere.length >= MISSED_RUNS_PLATFORM_ALERT &&
    new Set(lateAnywhere.map((row) => row.organizationId)).size >= 3;
  if (platformWide) {
    logSystemError(
      ErrorCategory.WORKFLOW_ENGINE,
      "[FailureAlerts] Many scheduled workflows have not run; the scheduler may be down",
      new Error(`${lateAnywhere.length} schedules late`),
      { late: String(lateAnywhere.length) }
    );
  }

  const counting = new Map<string, Date | null>();
  const late: ((typeof candidates)[number] & {
    dueAt: Date;
    refusal: Refusal | null;
  })[] = [];
  for (const row of dueAnywhere) {
    if (!isFailureAlertsEnabledForOrg(row.organizationId)) {
      continue;
    }
    if (!counting.has(row.organizationId)) {
      const stored = (await loadOrgPolicy(row.organizationId)).countingSince;
      if (!stored) {
        // Store the start, so later cycles measure from it rather than from their own now.
        await ensureOrgSettings(row.organizationId, now);
      }
      counting.set(row.organizationId, stored);
    }
    // A new org starts counting now, so nothing before this cycle is "late".
    const since = counting.get(row.organizationId) ?? now;
    const dueAt = missedDueAt({
      schedule: row,
      lastStartedAt: row.lastStartedAt,
      notBefore: new Date(
        Math.max(since.getTime(), row.scheduleSince.getTime())
      ),
      now,
    });
    if (dueAt) {
      late.push({
        ...row,
        dueAt,
        refusal: refusalFor(refusals, row, dueAt, now),
      });
    }
  }

  const opened: OpenedIncident[] = [];
  for (const row of late) {
    if (
      platformWide &&
      !row.refusal &&
      now.getTime() - row.dueAt.getTime() < PLATFORM_HOLD_MS
    ) {
      continue;
    }
    try {
      await ensureOrgSettings(row.organizationId, now);
      const policy = await loadEffectivePolicy(
        row.organizationId,
        row.workflowId
      );
      if (
        isWorkflowAlertsPaused(policy, now) ||
        activePause(policy.orgPausedUntil, now)
      ) {
        continue;
      }
      const [inserted] = await db
        .insert(workflowFailureIncidents)
        .values({
          organizationId: row.organizationId,
          workflowId: row.workflowId,
          openedBy: "missed",
          threshold: policy.threshold,
          failureCount: 0,
          firstFailedAt: row.dueAt,
          lastFailedAt: row.dueAt,
          // Marks it refused (isRefusedIncident): the refusal and its stored reason.
          lastFailedExecutionId: row.refusal?.id ?? null,
          lastError: row.refusal ? (row.refusal.error ?? "") : null,
          lastNotifiedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: workflowFailureIncidents.id });
      if (inserted) {
        stats.incidentsOpened += 1;
        opened.push({
          id: inserted.id,
          organizationId: row.organizationId,
          workflowId: row.workflowId,
          refused: Boolean(row.refusal),
        });
        if (row.refusal) {
          continue;
        }
        // The message tells customers our team is alerted: make it true.
        logSystemWarn(
          ErrorCategory.WORKFLOW_ENGINE,
          "[FailureAlerts] A scheduled run did not start",
          new Error(`due at ${row.dueAt.toISOString()}`),
          { workflow_id: row.workflowId, organization_id: row.organizationId }
        );
      }
    } catch (error) {
      logSystemError(
        ErrorCategory.WORKFLOW_ENGINE,
        "[FailureAlerts] Could not check a schedule for a missed run",
        error,
        { workflow_id: row.workflowId }
      );
    }
  }
  await queueAlerts(opened, now, stats);
  await refreshMissedRefusals(now);
  // Every org, whatever its rollout or pause; an outage is already reported above.
  if (!platformWide) {
    await reportSlotsWithoutRunRow(lateAnywhere, now);
  }
}

/** Records the newest trigger-fed row taken, for the watchdog; never holds up the cycle. */
async function beat(claimed: number, fedAt: string | null): Promise<void> {
  const fed = fedAt ? sql`${fedAt}::timestamp` : sql`NULL::timestamp`;
  await db
    .insert(failureAlertHeartbeat)
    .values({ name: EVALUATE_HEARTBEAT, claimed, fedAt: sql`${fed}` })
    .onConflictDoUpdate({
      target: failureAlertHeartbeat.name,
      set: {
        beatAt: sql`now()`,
        claimed,
        fedAt: sql`greatest(${failureAlertHeartbeat.fedAt}, ${fed})`,
      },
    })
    .catch((error: unknown) => {
      logSystemError(
        ErrorCategory.WORKFLOW_ENGINE,
        "[FailureAlerts] Could not write the heartbeat",
        error
      );
    });
}

/** Drain the queue in batches until it is empty or the budget runs out, then queue the alerts. */
export async function evaluateQueuedWorkflows(
  now: Date,
  stats: EvaluationStats,
  deadline: number = Date.now() + EVALUATE_BUDGET_MS
): Promise<void> {
  const opened: OpenedIncident[] = [];
  const started = Date.now();
  const seen = new Set<string>();
  let fed: string | null = null;
  let full = true;
  while (full && Date.now() < deadline) {
    const claimed = await claimQueue(seen);
    full = claimed.length >= MAX_WORKFLOWS_PER_RUN;
    const lease = claimed[0]?.lease ?? "";
    for (const row of claimed) {
      seen.add(row.workflowId);
      fed = newestFed([fed, row.fedAt]);
    }
    // Rechecks are dated from this batch's time, so they are not due again within the budget.
    const batchNow = new Date(now.getTime() + Date.now() - started);
    const live = await dropOutsideRollout(claimed, lease);
    for (const [index, { workflowId }] of live.entries()) {
      if (Date.now() >= deadline) {
        await handBack(live.slice(index), lease);
        break;
      }
      try {
        const recheckAt = await evaluateWorkflow(
          workflowId,
          batchNow,
          opened,
          stats
        );
        await releaseQueue(workflowId, lease, recheckAt);
      } catch (error) {
        // Leave the lease, so the workflow returns in five minutes.
        logSystemError(
          ErrorCategory.WORKFLOW_ENGINE,
          "[FailureAlerts] Could not evaluate workflow",
          error,
          { workflow_id: workflowId }
        );
      }
    }
  }
  if (seen.size > 0) {
    await beat(seen.size, fed);
  }
  await queueAlerts(opened, now, stats);
}
