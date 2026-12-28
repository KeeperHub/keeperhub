import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { workflowExecutions } from "@/lib/db/schema";
import { refusedSql } from "@/lib/workflow/refused-runs";

/**
 * startup-times.ts in SQL, for filters and averages. A test runs both on the
 * same rows. Statuses are literals, so the partial indexes match.
 */

const runs = workflowExecutions;

/** The value JavaScript sees: a Date has no microseconds. */
function whole(time: SQLWrapper): SQL {
  return sql`date_trunc('milliseconds', ${time})`;
}

function msBetween(from: SQLWrapper, to: SQLWrapper): SQL {
  return sql`(EXTRACT(EPOCH FROM (${to} - ${from})) * 1000)`;
}

const created = whole(runs.startedAt);
/** Started by a caller, so it never has a source time. */
const called = sql`(${runs.triggeredByCredentialType} IN ('session', 'org_api_key', 'oauth') OR ${runs.triggerSource} IN ('manual', 'webhook', 'mcp'))`;
/** Null when it is not known when the run was triggered. */
const source = sql`CASE WHEN ${whole(runs.sourceAt)} < ${created} THEN ${whole(runs.sourceAt)} WHEN ${called} THEN ${created} END`;

/** A time after the creation of the run; null for an earlier one, which cannot be right. */
function sinceCreated(time: SQLWrapper): SQL {
  return sql`CASE WHEN ${whole(time)} >= ${created} THEN ${whole(time)} END`;
}

const started = sinceCreated(runs.executionStartedAt);

const noStepBegan = sql`(COALESCE(${runs.currentNodeId}, '') = '' AND COALESCE(${runs.completedSteps}, '') !~ '[1-9]')`;

/** A run that started. Reads only columns of idx_workflow_executions_started. */
export const startedSql = sql`${runs.executionStartedAt} IS NOT NULL`;
const neverStartedStatuses = sql`${runs.status} IN ('error', 'system_error', 'cancelled')`;

/** `startState` never_started, without the runs that were refused or skipped. */
export const neverStartedSql = sql`(${runs.executionStartedAt} IS NULL AND ${neverStartedStatuses} AND ${noStepBegan} AND NOT ${refusedSql(runs)})`;

/** `startState` waiting. */
export const waitingSql = sql`(${runs.executionStartedAt} IS NULL AND ${runs.status} IN ('phantom', 'pending', 'running') AND ${noStepBegan})`;

export const startedStartupMs = msBetween(source, started);

export const neverStartedStartupMs = msBetween(
  source,
  sinceCreated(runs.completedAt)
);

/** What a waiting run has waited until `now`. */
export function waitingStartupMs(now: Date): SQL {
  return msBetween(
    source,
    sql`GREATEST(${now.toISOString()}::timestamp, ${created})`
  );
}

/** `runnerStartMs` of a run with a runner of its own; an in-process run has none. */
export const runnerStartMs = sql`CASE WHEN ${whole(runs.pickedUpAt)} < ${started} THEN ${msBetween(sql`GREATEST(${whole(runs.pickedUpAt)}, ${created})`, started)} END`;

/** `executionMs` of a run that started, from the columns of its index alone. */
export const startedExecutionMs = sql`CASE
  WHEN ${runs.completedAt} IS NULL THEN ${runs.duration}
  WHEN ${whole(runs.completedAt)} >= ${whole(runs.executionStartedAt)}
    THEN LEAST(${runs.duration}, ${msBetween(whole(runs.executionStartedAt), whole(runs.completedAt))})
END`;

/** `executionMs` of any run. */
export const executionMsSql = sql`CASE
  WHEN ${startedSql} THEN ${startedExecutionMs}
  WHEN ${noStepBegan} AND ${runs.status} IN ('phantom', 'pending', 'running', 'error', 'system_error', 'cancelled', 'skipped') THEN NULL
  ELSE ${runs.duration}
END`;

/** Low latency was on, but the run got Standard latency. */
export const lowLatencyMissedSql = sql`(${runs.startType} = 'standard' AND COALESCE(${runs.startFallbackReason}, 'not_requested') <> 'not_requested')`;

/** The latency of a run that has not started is its setting; null when it has none. */
export const settingLatencySql = sql`CASE ${runs.lowLatencySetting} WHEN true THEN 'low-latency' WHEN false THEN 'standard' END`;
