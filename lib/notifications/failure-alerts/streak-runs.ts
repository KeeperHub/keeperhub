import "server-only";

import {
  and,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { db } from "@/lib/db";
import { countedRunSql } from "@/lib/db/counted-runs";
import { workflowExecutions } from "@/lib/db/schema";
import { WALLET_BUSY_PATTERN } from "@/lib/errors/classify";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { STATE_REFUSAL_PATTERN } from "@/lib/workflow/not-executable";
import {
  acceptedRunBetween,
  automatedSql,
  outerRun,
  refusedSql,
} from "@/lib/workflow/refused-runs";
import type { CountedFailures } from "./constants";
import { isRefusedRun, type StreakRun } from "./streak";

/** Refused before it started (plan limit, unpaid, not runnable): neither a run nor a failure. */
export const REFUSED_RUN_SQL = refusedSql(workflowExecutions);

/** isAutomatedRun in SQL: a person's run never says a schedule is working. */
export const AUTOMATED_RUN_SQL = automatedSql(workflowExecutions);

/** A refused row spans at most its UTC hour (lib/workflow/refused-runs.ts). */
const REFUSAL_BUCKET_SPAN_MS = 60 * 60 * 1000;

/** A refused row (one per workflow, reason and hour): refusedAt is its newest refusal, refusals how many it holds. */
export type RefusedRun = {
  id: string;
  error: string | null;
  errorCategory: string | null;
  startedAt: Date;
  refusedAt: Date;
  refusals: number;
};

/** When an attempt happened: a refused row's newest refusal, else its start. */
const ATTEMPT_AT_SQL = sql<Date>`CASE WHEN ${REFUSED_RUN_SQL}
  THEN coalesce(${workflowExecutions.completedAt}, ${workflowExecutions.startedAt})
  ELSE ${workflowExecutions.startedAt} END`;

/** An accepted run inside a refused row: only a run written out of order leaves one. */
const SPANS_ACCEPTED_SQL = acceptedRunBetween(
  outerRun("started_at"),
  sql`coalesce(${outerRun("completed_at")}, ${outerRun("started_at")})`,
  false
);

/** output.refusals as an int when it is a plain JSON integer of at most 9 digits, else NULL: a run's output can hold anything. */
const STORED_REFUSALS_SQL = sql`CASE WHEN jsonb_typeof(${workflowExecutions.output}->'refusals') = 'number'
  THEN substring(${workflowExecutions.output}->>'refusals' from '^[0-9]{1,9}$')::int END`;

/** Refusals a row stands for: one if an accepted run split it (only the later one counts); old rows hold one. */
const REFUSALS_SQL = sql<number>`CASE WHEN ${SPANS_ACCEPTED_SQL} THEN 1
  ELSE greatest(coalesce(${STORED_REFUSALS_SQL}, 1), 1) END`;

type KindColumns = Record<"status" | "errorType", SQLWrapper>;

/** A System, Provider or unrecognised failure (streak.ts isPlatformSide). */
function platformSideSql(runs: KindColumns): SQL {
  return sql`(${runs.status} = 'system_error'
  OR (${runs.status} = 'error'
    AND (${runs.errorType} IS NOT DISTINCT FROM ${ExecutionErrorType.SYSTEM}
      OR ${runs.errorType} IS NOT DISTINCT FROM ${ExecutionErrorType.PROVIDER})))`;
}
const PLATFORM_SIDE_SQL = platformSideSql(workflowExecutions);

/** Finished automated attempts, expired signals left out; failures as `kinds` keeps them. */
function attemptRows(
  workflowId: string,
  since: Date | null,
  kinds: SQL | undefined
): SQL | undefined {
  return and(
    eq(workflowExecutions.workflowId, workflowId),
    isNotNull(workflowExecutions.completedAt),
    isNull(workflowExecutions.deletedAt),
    AUTOMATED_RUN_SQL,
    // A not landed run is accepted (as acceptedRunSql), so it ends a refusal streak;
    // the failure streak steps over it (loadStreakRuns).
    sql`${workflowExecutions.status} <> 'phantom'`,
    kinds,
    // A skip with no category (an expired Pyth signal) was never an attempt.
    sql`(${workflowExecutions.status} <> 'skipped' OR ${workflowExecutions.errorCategory} IS NOT NULL)`,
    // Refused for a state the evaluator already holds or closes (halt, turned off): stale once it is over.
    sql`(${workflowExecutions.status} <> 'skipped' OR ${workflowExecutions.error} IS NULL
      OR ${workflowExecutions.error} !~ ${STATE_REFUSAL_PATTERN})`,
    since
      ? sql`${ATTEMPT_AT_SQL} >= ${sql.param(since, workflowExecutions.startedAt)}`
      : undefined,
    // Index bound: a row's attempt time is under an hour after its start.
    since ? gte(workflowExecutions.startedAt, beforeBucket(since)) : undefined
  );
}

/**
 * Attempts for the refusal rules, whatever kinds are counted: a platform-side
 * failure is stepped over, any other run was accepted (acceptedRunSql).
 */
export function attemptConditions(
  workflowId: string,
  since: Date | null
): SQL | undefined {
  return attemptRows(workflowId, since, sql`NOT ${PLATFORM_SIDE_SQL}`);
}

/** Attempts as the failure streak counts them (pause notices). */
export function countedAttemptConditions(
  workflowId: string,
  since: Date | null,
  counted: CountedFailures
): SQL | undefined {
  return attemptRows(
    workflowId,
    since,
    and(uncountedFailuresSql(counted), releaseCutoffSql(counted))
  );
}

/** The earliest start of a row whose attempt time is `at` or later. */
export function beforeBucket(at: Date): Date {
  return new Date(at.getTime() - REFUSAL_BUCKET_SPAN_MS);
}

// The newest `count` by start (index order) all happened at or after the count-th
// start; a row starting over an hour before it happened before all of them.
async function attemptWindowStart(
  workflowId: string,
  count: number,
  since: Date | null
): Promise<Date | null> {
  const rows = await db
    .select({ startedAt: workflowExecutions.startedAt })
    .from(workflowExecutions)
    .where(attemptConditions(workflowId, since))
    .orderBy(desc(workflowExecutions.startedAt))
    .limit(count);
  const oldest = rows.at(-1);
  return rows.length === count && oldest
    ? beforeBucket(oldest.startedAt)
    : since;
}

/**
 * Its newest attempts, newest first, when they were all refused and hold at
 * least `events` refusals between them; else null.
 */
export async function loadRefusalStreak(
  workflowId: string,
  events: number,
  since: Date | null
): Promise<RefusedRun[] | null> {
  // Each row holds at least one refusal, so `events` rows always suffice.
  const windowStart = await attemptWindowStart(workflowId, events, since);
  const rows = await db
    .select({
      id: workflowExecutions.id,
      status: workflowExecutions.status,
      error: workflowExecutions.error,
      errorCategory: workflowExecutions.errorCategory,
      billable: workflowExecutions.billable,
      startedAt: workflowExecutions.startedAt,
      refusedAt: ATTEMPT_AT_SQL.mapWith(workflowExecutions.startedAt),
      refusals: REFUSALS_SQL.mapWith(Number),
    })
    .from(workflowExecutions)
    .where(
      and(
        attemptConditions(workflowId, since),
        windowStart ? gte(workflowExecutions.startedAt, windowStart) : undefined
      )
    )
    .orderBy(desc(ATTEMPT_AT_SQL), desc(workflowExecutions.id))
    .limit(events);
  const streak: RefusedRun[] = [];
  let total = 0;
  for (const row of rows) {
    if (!isRefusedRun(row)) {
      return null;
    }
    streak.push({
      id: row.id,
      error: row.error,
      errorCategory: row.errorCategory,
      startedAt: row.startedAt,
      refusedAt: row.refusedAt,
      refusals: row.refusals,
    });
    total += row.refusals;
    if (total >= events) {
      return streak;
    }
  }
  return null;
}

/** Its newest refused attempt from `since` on, whatever came after it. */
export async function loadNewestRefusal(
  workflowId: string,
  since: Date
): Promise<RefusedRun | null> {
  const [row] = await db
    .select({
      id: workflowExecutions.id,
      error: workflowExecutions.error,
      errorCategory: workflowExecutions.errorCategory,
      startedAt: workflowExecutions.startedAt,
      refusedAt: ATTEMPT_AT_SQL.mapWith(workflowExecutions.startedAt),
      refusals: REFUSALS_SQL.mapWith(Number),
    })
    .from(workflowExecutions)
    .where(and(attemptConditions(workflowId, since), REFUSED_RUN_SQL))
    .orderBy(desc(ATTEMPT_AT_SQL), desc(workflowExecutions.id))
    .limit(1);
  return row ?? null;
}

// classify.ts's Wallet is busy rule, for Postgres (~* matches without case, as the i flag does).
const WALLET_BUSY_SQL = WALLET_BUSY_PATTERN.source;

/** The key of idx_workflow_executions_workflow_started_counted_v2 (0186); written the same so the planner matches it. */
const COUNTED_STARTED_AT_SQL = sql`(CASE WHEN ${workflowExecutions.status} <> 'skipped' THEN ${workflowExecutions.startedAt} END)`;

/** Failures of a kind the rules leave out (summarizeStreak steps over them), so they take no window slot. */
function uncountedFailuresSql(
  counted: CountedFailures,
  runs: KindColumns = workflowExecutions
): SQL | undefined {
  return and(
    counted.external
      ? undefined
      : sql`(${runs.status} <> 'error'
          OR ${runs.errorType} IS DISTINCT FROM ${ExecutionErrorType.EXTERNAL})`,
    counted.system
      ? undefined
      : sql`(${runs.status} <> 'system_error'
          AND (${runs.status} <> 'error'
            OR ${runs.errorType} IS DISTINCT FROM ${ExecutionErrorType.PROVIDER}))`
  );
}

/**
 * System and unrecognised failures from before this release (streak.ts predatesKindsCounting).
 * Not in loadStreakRuns: its index cannot hold a parameter, and the streak steps over them anyway.
 */
function releaseCutoffSql(
  counted: CountedFailures,
  runs: KindColumns & { completedAt: SQLWrapper } = workflowExecutions
): SQL | undefined {
  const since = counted.newKindsSince;
  return since
    ? sql`NOT (${platformSideSql(runs)}
        AND ${runs.completedAt} < ${sql.param(since, workflowExecutions.completedAt)})`
    : undefined;
}

/**
 * Whether the newest attempt the streak counts failed or was refused (pause notices).
 * Kinds are filtered over the newest STREAK_SCAN_ROWS attempts only, as in loadStreakRuns.
 */
export async function newestCountedAttemptFailed(
  workflowId: string,
  counted: CountedFailures
): Promise<boolean> {
  const recent = db
    .select({
      status: workflowExecutions.status,
      errorType: workflowExecutions.errorType,
      completedAt: workflowExecutions.completedAt,
      startedAt: workflowExecutions.startedAt,
      refused: sql<boolean>`${REFUSED_RUN_SQL}`.as("refused"),
    })
    .from(workflowExecutions)
    .where(
      and(
        attemptRows(workflowId, null, undefined),
        // Neither a failure nor a success: stepped over, as the failure streak does.
        sql`${workflowExecutions.status} <> 'not_landed'`
      )
    )
    .orderBy(desc(workflowExecutions.startedAt))
    .limit(STREAK_SCAN_ROWS)
    .as("recent");
  const [run] = await db
    .select({ status: recent.status, refused: recent.refused })
    .from(recent)
    .where(
      and(
        uncountedFailuresSql(counted, recent),
        releaseCutoffSql(counted, recent)
      )
    )
    .orderBy(desc(recent.startedAt))
    .limit(1);
  return (
    run?.status === "error" ||
    run?.status === "system_error" ||
    run?.refused === true
  );
}

/** Most rows read to fill a streak window when a kind is unchecked. */
export const STREAK_SCAN_ROWS = 1000;

/**
 * Newest finished runs, without refusals or failures of a kind not counted
 * (summarizeStreak steps over them too). Not landed runs only for the not-landing streak.
 */
export async function loadStreakRuns(
  workflowId: string,
  limit: number,
  counted: CountedFailures,
  options: { notLanded?: boolean } = {}
): Promise<StreakRun[]> {
  const newest = db
    .select({
      id: workflowExecutions.id,
      status: workflowExecutions.status,
      triggerSource: workflowExecutions.triggerSource,
      credentialType: workflowExecutions.triggeredByCredentialType,
      startedAt: workflowExecutions.startedAt,
      completedAt: workflowExecutions.completedAt,
      error: workflowExecutions.error,
      errorType: workflowExecutions.errorType,
      errorCategory: workflowExecutions.errorCategory,
      errorCode: workflowExecutions.errorCode,
      billable: workflowExecutions.billable,
      skipSwitchOff: workflowExecutions.skipSwitchOff,
    })
    .from(workflowExecutions)
    .where(
      and(
        eq(workflowExecutions.workflowId, workflowId),
        isNotNull(workflowExecutions.completedAt),
        isNull(workflowExecutions.deletedAt),
        sql`NOT ${REFUSED_RUN_SQL}`,
        // Stepped over by summarizeStreak; filtered here so it takes no window slot.
        // A literal, in the predicate of idx_..._started_landed_v2 (0186): no heap filter.
        options.notLanded
          ? undefined
          : sql`${workflowExecutions.status} <> 'not_landed'`,
        // A busy run the skip_if_running switch let through takes no window slot (streak.ts steps over it too).
        // Trimmed as the classifier trims; a NULL error is no busy refusal and stays (streak.ts agrees).
        sql`NOT (${workflowExecutions.skipSwitchOff} IS TRUE AND ${workflowExecutions.status} = 'error'
          AND btrim(coalesce(${workflowExecutions.error}, '')) ~* ${WALLET_BUSY_SQL})`,
        // The index predicate, verbatim (literals), so the planner can use it.
        countedRunSql(workflowExecutions)
      )
    )
    .orderBy(desc(COUNTED_STARTED_AT_SQL));
  if (!uncountedFailuresSql(counted)) {
    return await newest.limit(limit);
  }
  // An unchecked kind is no index condition: look at the newest STREAK_SCAN_ROWS only,
  // so a long outage of that kind stays cheap (older counted failures behind it wait).
  const recent = newest.limit(STREAK_SCAN_ROWS).as("recent");
  return await db
    .select()
    .from(recent)
    .where(uncountedFailuresSql(counted, recent))
    .orderBy(desc(recent.startedAt))
    .limit(limit);
}
