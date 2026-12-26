import type { WorkflowExecutionStatus } from "@/lib/errors/execution-status";
import { isRefusedRun } from "@/lib/notifications/failure-alerts/streak";
import type { StartFallbackReason, StartType } from "@/lib/workflow/start-type";

/**
 * How long a run waited before it started and how long it then worked, as the
 * API, the MCP tools and the screens show it.
 */

type StartState =
  | "started"
  | "waiting"
  | "never_started"
  | "not_recorded"
  | "not_applicable";

type RunTrigger =
  | "schedule"
  | "block"
  | "slot"
  | "missed-slot"
  | "event"
  | "price"
  | "webhook"
  | "manual"
  | "api";

/** The fields every run gets in the API. */
export type RunTimes = {
  startState: StartState;
  trigger: RunTrigger | null;
  blockNumber: number | null;
  sourceAt: string | null;
  pickedUpAt: string | null;
  executionStartedAt: string | null;
  startupMs: number | null;
  triggerDelayMs: number | null;
  queueMs: number | null;
  runnerStartMs: number | null;
  executionMs: number | null;
  startType: StartType | null;
  lowLatencyFallbackReason: StartFallbackReason | null;
  lowLatencySetting: boolean | null;
};

type RunBlock = Pick<RunTimes, "trigger" | "blockNumber">;

/** The columns of a run its times are read from. */
export type RunTimesRow = {
  status: WorkflowExecutionStatus;
  startedAt: Date;
  completedAt: Date | null;
  duration: string | null;
  currentNodeId: string | null;
  completedSteps: string | null;
  errorCategory: string | null;
  errorCode: string | null;
  billable: boolean;
  triggerSource: string | null;
  triggeredByCredentialType: string | null;
  sourceAt: Date | null;
  pickedUpAt: Date | null;
  executionStartedAt: Date | null;
  startType: StartType | null;
  startFallbackReason: StartFallbackReason | null;
  lowLatencySetting: boolean | null;
  /** blockRunInputSql: the few input values of a block run that say what started it. */
  blockRunInput: unknown;
};

const WAITING_STATUSES: readonly WorkflowExecutionStatus[] = [
  "phantom",
  "pending",
  "running",
];
const NEVER_STARTED_STATUSES: readonly WorkflowExecutionStatus[] = [
  "error",
  "system_error",
  "cancelled",
  "skipped",
];

function startStateOf(run: RunTimesRow): StartState {
  if (run.executionStartedAt) {
    return "started";
  }
  if (run.currentNodeId || Number(run.completedSteps ?? 0) > 0) {
    return "not_recorded";
  }
  if (WAITING_STATUSES.includes(run.status)) {
    return "waiting";
  }
  return NEVER_STARTED_STATUSES.includes(run.status)
    ? "never_started"
    : "not_recorded";
}

type StartupParts = Pick<
  RunTimes,
  "startupMs" | "triggerDelayMs" | "queueMs" | "runnerStartMs"
>;

const NO_STARTUP: StartupParts = {
  startupMs: null,
  triggerDelayMs: null,
  queueMs: null,
  runnerStartMs: null,
};

function msBetween(from: number | null, to: number | null): number | null {
  return from === null || to === null ? null : to - from;
}

/**
 * Null for a part that is not known: it has not ended, was not recorded, or its
 * times are out of order because clocks disagree.
 */
function startupPartsOf(run: RunTimesRow, state: StartState): StartupParts {
  if (state === "not_recorded" || state === "not_applicable") {
    return NO_STARTUP;
  }
  // Refused or skipped: such a run was never going to start.
  if (state === "never_started" && isRefusedRun(run)) {
    return NO_STARTUP;
  }
  const created = run.startedAt.getTime();
  const source =
    run.sourceAt && run.sourceAt < run.startedAt
      ? run.sourceAt.getTime()
      : null;
  const stopped =
    state === "never_started" ? run.completedAt : run.executionStartedAt;
  const end = stopped && stopped >= run.startedAt ? stopped.getTime() : null;
  const triggerDelayMs = msBetween(source, created);
  // Only a called run has no source; for any other, counting from its creation would be too short.
  const called = CALLED_TRIGGERS.includes(triggerOf(run).trigger);
  const startupMs = msBetween(called ? (source ?? created) : source, end);

  if (run.startType === "in-process") {
    const queueMs = msBetween(created, end);
    return { startupMs, triggerDelayMs, queueMs, runnerStartMs: null };
  }
  if (!run.pickedUpAt) {
    const queueMs = stoppedInQueue(run, state) ? msBetween(created, end) : null;
    return { startupMs, triggerDelayMs, queueMs, runnerStartMs: null };
  }
  const picked = run.pickedUpAt.getTime();
  return {
    startupMs,
    triggerDelayMs,
    queueMs:
      picked > created ? Math.min(picked, end ?? picked) - created : null,
    runnerStartMs:
      end !== null && picked < end ? end - Math.max(picked, created) : null,
  };
}

/** The reaper's code for a run that nobody picked up. */
const NEVER_PICKED_UP_CODE = "P-0005";
/** Codes of a run that may have been picked up before it failed to start. */
const PICKED_UP_CODES = ["P-0001", "P-0002", "P-0003", "P-0004"];
const CALLED_TRIGGERS: (RunTrigger | null)[] = ["manual", "webhook", "api"];

/**
 * Whether a run without a pickup time really ended in the queue. Without the
 * code that says so, not known when its times were not recorded: an older run,
 * the run_times switch, or an event without a source time.
 * Only a run that left the queue can be cancelled.
 */
function stoppedInQueue(run: RunTimesRow, state: StartState): boolean {
  if (run.errorCode === NEVER_PICKED_UP_CODE) {
    return true;
  }
  return (
    state === "never_started" &&
    run.status !== "cancelled" &&
    !PICKED_UP_CODES.includes(run.errorCode ?? "") &&
    (run.sourceAt !== null || CALLED_TRIGGERS.includes(triggerOf(run).trigger))
  );
}

/** The stored duration of a cancelled or timed-out run includes its wait, so it is capped. */
function executionMsOf(run: RunTimesRow, state: StartState): number | null {
  if (state === "waiting" || state === "never_started") {
    return null;
  }
  const stored = run.duration === null ? Number.NaN : Number(run.duration);
  const duration = Number.isFinite(stored) ? stored : null;
  if (!(run.executionStartedAt && run.completedAt)) {
    return duration;
  }
  const measured = run.completedAt.getTime() - run.executionStartedAt.getTime();
  if (measured < 0) {
    return null;
  }
  return duration === null ? measured : Math.min(duration, measured);
}

/** A run with one of these was started by a caller, whatever its trigger says. */
const CALLER_TRIGGERS = new Map<string | null, RunTrigger>([
  ["session", "manual"],
  ["org_api_key", "api"],
  ["oauth", "api"],
]);

const SOURCE_TRIGGERS = new Map<string | null, RunTrigger>([
  ["schedule", "schedule"],
  ["scheduled", "schedule"],
  ["block", "block"],
  ["event", "event"],
  ["webhook", "webhook"],
  ["manual", "manual"],
  ["upstream", "price"],
  ["mcp", "api"],
]);

function wholeNumber(value: unknown): number | null {
  return Number.isSafeInteger(value) ? (value as number) : null;
}

/** Nothing a caller sends can change it: input counts only for a block run. */
function triggerOf(run: RunTimesRow): RunBlock {
  const trigger =
    CALLER_TRIGGERS.get(run.triggeredByCredentialType) ??
    SOURCE_TRIGGERS.get(run.triggerSource) ??
    null;
  return trigger === "block"
    ? blockTriggerOf(run.blockRunInput)
    : { trigger, blockNumber: null };
}

/** What started a block run, from blockRunInputSql. */
export function blockTriggerOf(blockRunInput: unknown): RunBlock {
  const input = (blockRunInput ?? {}) as Record<string, unknown>;
  if (input.missedSlot === true) {
    return { trigger: "missed-slot", blockNumber: null };
  }
  return input.chainType === "solana"
    ? { trigger: "slot", blockNumber: wholeNumber(input.slot) }
    : { trigger: "block", blockNumber: wholeNumber(input.blockNumber) };
}

/**
 * A run's API fields. A `list` has the setting only until the run starts: then
 * it shows what the run really used. One run by itself always has it.
 */
export function runTimesOf(run: RunTimesRow, view: "list" | "run"): RunTimes {
  const startState = startStateOf(run);
  return {
    startState,
    ...triggerOf(run),
    sourceAt: run.sourceAt?.toISOString() ?? null,
    pickedUpAt: run.pickedUpAt?.toISOString() ?? null,
    executionStartedAt: run.executionStartedAt?.toISOString() ?? null,
    ...startupPartsOf(run, startState),
    executionMs: executionMsOf(run, startState),
    startType: run.startType,
    lowLatencyFallbackReason: run.startFallbackReason,
    lowLatencySetting:
      view === "run" ||
      startState === "waiting" ||
      startState === "never_started"
        ? run.lowLatencySetting
        : null,
  };
}

type StoredTimes =
  | "sourceAt"
  | "pickedUpAt"
  | "executionStartedAt"
  | "startType"
  | "startFallbackReason"
  | "lowLatencySetting"
  | "blockRunInput";

/** The same row with its times as API fields instead of the stored columns. */
export function withRunTimes<T extends RunTimesRow>(
  run: T,
  view: "list" | "run"
): Omit<T, StoredTimes> & RunTimes {
  const {
    sourceAt: _sourceAt,
    pickedUpAt: _pickedUpAt,
    executionStartedAt: _executionStartedAt,
    startType: _startType,
    startFallbackReason: _startFallbackReason,
    lowLatencySetting: _lowLatencySetting,
    blockRunInput: _blockRunInput,
    ...rest
  } = run;
  return { ...rest, ...runTimesOf(run, view) };
}

/** A direct execution has no queue and no runner. */
export function directRunTimes(executionMs: number | null): RunTimes {
  return {
    startState: "not_applicable",
    trigger: null,
    blockNumber: null,
    sourceAt: null,
    pickedUpAt: null,
    executionStartedAt: null,
    ...NO_STARTUP,
    executionMs,
    startType: null,
    lowLatencyFallbackReason: null,
    lowLatencySetting: null,
  };
}
