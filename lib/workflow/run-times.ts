import { type SQL, sql } from "drizzle-orm";
import { workflowExecutions } from "@/lib/db/schema";
import { recordSourceTimeDropped } from "@/lib/metrics/collectors/prometheus";
import { isSwitchedOff } from "@/lib/platform-switches";
import {
  getWorkflowExecutionPriority,
  lowLatencyAppliesTo,
} from "@/lib/workflow/execution-priority";
import type { StartFallbackReason, StartType } from "@/lib/workflow/start-type";

/**
 * When a run was caused, picked up and started, on its workflow_executions
 * row. Display only: quotas, billing and the reaper keep using started_at.
 */

const SOURCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SOURCE_MAX_AHEAD_MS = 60 * 1000;

/**
 * The input values that say which block started a run (RunTimesRow.blockRunInput).
 * Null for any other trigger, so a list does not read every run's input. A caller
 * can send any input for a block run, so only values of the expected type are read.
 */
export function blockRunInputSql(): SQL<unknown> {
  const { input, triggerSource } = workflowExecutions;
  const numberOf = (key: string): SQL =>
    sql`CASE WHEN jsonb_typeof(${input}->${key}) = 'number' THEN ${input}->${key} END`;
  return sql`CASE WHEN ${triggerSource} = 'block' THEN jsonb_build_object('blockNumber', ${numberOf("blockNumber")}, 'missedSlot', ${input}->'missedSlot' = 'true'::jsonb, 'chainType', CASE WHEN ${input}->>'chainType' = 'solana' THEN 'solana' END, 'slot', ${numberOf("slot")}) END`;
}

/** The message field a source time was read from. */
type SourceTimeField =
  | "source_at"
  | "trigger_time"
  | "block_time"
  | "publish_time";

function dropped(
  field: SourceTimeField,
  reason: "not_a_time" | "too_old" | "too_far_ahead"
): null {
  recordSourceTimeDropped({ field, reason });
  return null;
}

/** The time, or null when it is not a time from 7 days ago to 1 minute ahead. */
function plausible(
  ms: number,
  field: SourceTimeField,
  now: number
): Date | null {
  if (!Number.isFinite(ms)) {
    return dropped(field, "not_a_time");
  }
  if (ms < now - SOURCE_MAX_AGE_MS) {
    return dropped(field, "too_old");
  }
  if (ms > now + SOURCE_MAX_AHEAD_MS) {
    return dropped(field, "too_far_ahead");
  }
  return new Date(ms);
}

/** Null for a missing value too, which is not counted as dropped. */
export function sourceTimeFromSeconds(
  value: unknown,
  field: SourceTimeField,
  now: number = Date.now()
): Date | null {
  if (value === undefined || value === null) {
    return null;
  }
  return plausible(
    typeof value === "number" ? value * 1000 : Number.NaN,
    field,
    now
  );
}

export function sourceTimeFromIso(
  value: unknown,
  field: SourceTimeField,
  now: number = Date.now()
): Date | null {
  if (value === undefined || value === null) {
    return null;
  }
  return plausible(
    typeof value === "string" ? Date.parse(value) : Number.NaN,
    field,
    now
  );
}

/** Whether Low latency is on in this version; null when this trigger has no such setting. */
export function lowLatencySettingFor(
  nodes: readonly unknown[],
  triggerType: string
): boolean | null {
  return lowLatencyAppliesTo(nodes, triggerType)
    ? getWorkflowExecutionPriority(nodes) === "low-latency"
    : null;
}

function timestampSql(time: Date): SQL {
  return sql`${time.toISOString()}::timestamp`;
}

/** source_at for a new run: never later than the run itself. */
export function newRunSourceAt(time: Date | null): SQL | null {
  return time && sql`LEAST(${timestampSql(time)}, now()::timestamp)`;
}

/** picked_up_at: the database's clock, less the time since the message arrived. */
export function pickedUpAt(receivedAt: number, now: number = Date.now()): SQL {
  return agoSql(now - receivedAt);
}

function agoSql(ms: number): SQL {
  return sql`now() - make_interval(secs => ${Math.max(0, ms) / 1000})`;
}

/** What the executor writes about a run's times when it claims the run. */
export type ClaimTimes = {
  sourceAt: Date | null;
  receivedAt: number;
};

/**
 * The timing part of a claim. A reaped run can be claimed again, so everything
 * its closed attempt left is cleared, also when `times` is null (switch off).
 */
export function claimTimeFields(times: ClaimTimes | null) {
  return {
    pickedUpAt: times ? pickedUpAt(times.receivedAt) : null,
    ...(times?.sourceAt && {
      sourceAt: sql`COALESCE(${workflowExecutions.sourceAt}, LEAST(${timestampSql(times.sourceAt)}, ${workflowExecutions.startedAt}))`,
    }),
    executionStartedAt: null,
    startType: null,
    startFallbackReason: null,
    duration: null,
    errorType: null,
    errorCategory: null,
  };
}

/** How a run started. Null when its times are not recorded. */
export type RunStart = {
  type: StartType;
  fallbackReason: StartFallbackReason | null;
};

/** False while an operator has the run_times switch off. */
export async function recordsRunTimes(): Promise<boolean> {
  return !(await isSwitchedOff("run_times"));
}

/** The start of a run whose engine runs inside the app. */
export async function appRunStart(): Promise<RunStart | null> {
  return (await recordsRunTimes())
    ? { type: "in-process", fallbackReason: null }
    : null;
}

export function runStartFields(start: RunStart | null): {
  startType: StartType | null;
  startFallbackReason: StartFallbackReason | null;
} {
  return {
    startType: start?.type ?? null,
    startFallbackReason: start?.fallbackReason ?? null,
  };
}

/**
 * The runner's start, for its own 'running' write. That write changes the
 * status anyway; a later write of these indexed columns would not be HOT.
 */
export function runnerStartFields(start: RunStart | null) {
  return {
    ...runStartFields(start),
    ...(start && {
      executionStartedAt: sql`COALESCE(${workflowExecutions.executionStartedAt}, now())`,
    }),
  };
}

/**
 * execution_started_at: the first engine start after a claim wins, and an ended
 * run is never stamped (system_error is: a reaped run can still start). Only
 * runs with a start type are recorded, so the run_times switch is read once.
 */
export function engineStartedAt(
  startedAt: number,
  now: number = Date.now()
): SQL {
  return sql`CASE WHEN ${workflowExecutions.executionStartedAt} IS NULL AND ${workflowExecutions.startType} IS NOT NULL AND ${workflowExecutions.status} IN ('pending', 'running', 'system_error') THEN ${agoSql(now - startedAt)} ELSE ${workflowExecutions.executionStartedAt} END`;
}
