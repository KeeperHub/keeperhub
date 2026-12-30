import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from "@/lib/utils/duration";
import { formatAverageDuration } from "@/lib/workflow/run-line";
import { runPath } from "@/lib/workflow/run-links";
import type {
  RunTimesMetric,
  RunTimesResponse,
  SlowestRun,
  SlowestWorkflow,
  TimeRange,
} from "./types";

/** What the run times graphs write: averages, slowest runs, notes and ticks. */

const TENTH_MS = 100;
/** The smallest average written as a value; below it, "<0.001ms". */
const MIN_SHOWN_MS = 0.001;

/** What an average writes of a time: milliseconds, tenths of a second, seconds or minutes. */
function cutAverage(ms: number): number {
  if (ms < 1) {
    return Math.floor(ms * 1000) / 1000;
  }
  let unit = MINUTE_MS;
  if (ms < SECOND_MS) {
    unit = 1;
  } else if (ms < MINUTE_MS) {
    unit = TENTH_MS;
  } else if (ms < HOUR_MS) {
    unit = SECOND_MS;
  }
  return Math.floor(ms / unit) * unit;
}

/**
 * "0.54ms", "540ms", "12.6s" with one decimal up to a minute, then "1m 15s". The
 * slowest run too, so that it never reads below the average beside it.
 */
export function averageText(ms: number): string {
  return ms < MIN_SHOWN_MS ? "<0.001ms" : formatAverageDuration(ms);
}

export type ShownAverages = {
  /** Not shown for Execution, whose runs can all be without a known Startup. */
  startup: number;
  execution: number;
  /** The sum of the two shown values, so they add up on the screen. */
  total: number;
};

/** The value formatAverageDuration writes; under a millisecond it has three decimals. */
export function shownAverage(ms: number): number {
  return cutAverage(ms);
}

/** The averages of a range or of one bar; null when no run is in it. */
export function shownAverages(of: {
  averageStartupMs: number | null;
  averageExecutionMs: number | null;
}): ShownAverages | null {
  if (of.averageExecutionMs === null) {
    return null;
  }
  const startup = cutAverage(of.averageStartupMs ?? 0);
  const execution = cutAverage(of.averageExecutionMs);
  // Rounded to the third decimal: 0.7 + 0.1 is 0.7999999999999999 in floats.
  const total = Math.round((startup + execution) * 1000) / 1000;
  return { startup, execution, total };
}

/** A workflow's average as the list writes it: Total from its two shown parts. */
export function workflowAverageText(
  workflow: SlowestWorkflow,
  metric: RunTimesMetric
): string {
  return averageText(shownAverages(workflow)?.[metric] ?? workflow.averageMs);
}

/** The averages of the period before, as they are written. */
export function shownPreviousAverages(
  of: Pick<
    RunTimesResponse,
    "previousAverageStartupMs" | "previousAverageExecutionMs"
  >
): ShownAverages | null {
  return shownAverages({
    averageStartupMs: of.previousAverageStartupMs,
    averageExecutionMs: of.previousAverageExecutionMs,
  });
}

/** The same for the period before; a dash when there is none. */
export function previousAverageText(
  workflow: SlowestWorkflow,
  metric: RunTimesMetric
): string {
  const before = shownPreviousAverages(workflow);
  return before ? averageText(before[metric]) : "-";
}

/** What the average counts; an Execution has no trigger. */
export function averageHelp(metric: RunTimesMetric): string {
  const help =
    "All times added up, divided by the number of workflow runs that started and ended. Direct runs, and older runs without a recorded start, are left out of this average. A run that a condition stopped after its first step counts with the time it took.";
  return metric === "execution"
    ? help
    : `${help} A run whose trigger time is not known is left out too.`;
}

/** "Dec 21", in the reader's zone and order, like the axis. */
export function shortDay(date: string): string {
  return new Date(date).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

/** The period the change compares with; the short form is for phones. */
export const PREVIOUS_PERIOD: Record<
  TimeRange,
  { long: string; short: string }
> = {
  "1h": { long: "previous hour", short: "previous 1h" },
  "24h": { long: "previous 24 hours", short: "previous 24h" },
  "7d": { long: "previous 7 days", short: "previous 7d" },
  "30d": { long: "previous 30 days", short: "previous 30d" },
  custom: { long: "previous period", short: "previous period" },
};

const RANGE_MS: Record<Exclude<TimeRange, "custom">, number> = {
  "1h": HOUR_MS,
  "24h": DAY_MS,
  "7d": 7 * DAY_MS,
  "30d": 30 * DAY_MS,
};

/** "Jan 12" while the range starts before the first recorded run. */
export function recordedSinceText(
  recordedSince: string | null,
  range: TimeRange,
  customStart: string | null,
  now: number
): string | null {
  if (recordedSince === null) {
    return null;
  }
  const start =
    range === "custom" ? Date.parse(customStart ?? "") : now - RANGE_MS[range];
  return start < Date.parse(recordedSince) ? shortDay(recordedSince) : null;
}

/** Opens the run in its workflow. */
export function slowestRunHref(run: SlowestRun): string {
  return runPath(run.workflowId, run.executionId);
}

/** "214 of 249", or a dash when no run had Low latency on. */
export function lowLatencyUseText(workflow: SlowestWorkflow): string {
  return workflow.lowLatencyRequestedCount === 0
    ? "-"
    : `${workflow.lowLatencyUsedCount.toLocaleString("en-US")} of ${workflow.lowLatencyRequestedCount.toLocaleString("en-US")}`;
}

type PlanState = {
  /** Billing is on; then the plan is known. */
  canOffer: boolean;
  planLacksIt: boolean;
  /** Whether the reader may change a workflow. */
  canEdit: boolean;
};

/** Nobody asked for Low latency here, or the plan lacks it and nobody got it. */
function isLowLatencyUnused(
  data: RunTimesResponse,
  planLacksIt: boolean
): boolean {
  return (
    (data.lowLatencyRequestedCount ?? 0) === 0 ||
    (planLacksIt && (data.lowLatencyUsedCount ?? 0) === 0)
  );
}

export function showsLowLatencyUse(
  data: RunTimesResponse,
  planLacksIt: boolean
): boolean {
  return data.metric === "startup" && !isLowLatencyUnused(data, planLacksIt);
}

const NOTE_MIN_RUNS = 20;
const NOTE_MIN_RUNNER_START_MS = 5 * SECOND_MS;

export type LowLatencyNote = {
  /** Null when there are too few runs, or the runners started fast. */
  averageRunnerStart: string | null;
  action: "get" | "turn-on";
};

/** The note under Startup times, or null when there is nothing to gain. */
export function lowLatencyNote(
  data: RunTimesResponse,
  { canOffer, planLacksIt, canEdit }: PlanState
): LowLatencyNote | null {
  const runCount = data.couldUseLowLatency?.runCount ?? 0;
  const averageMs = data.couldUseLowLatency?.averageRunnerStartMs ?? null;
  if (
    !(canOffer && (planLacksIt || canEdit)) ||
    data.metric !== "startup" ||
    runCount === 0 ||
    !isLowLatencyUnused(data, planLacksIt)
  ) {
    return null;
  }
  const isWorthNumbers =
    runCount >= NOTE_MIN_RUNS &&
    averageMs !== null &&
    averageMs > NOTE_MIN_RUNNER_START_MS;
  return {
    averageRunnerStart: isWorthNumbers ? averageText(averageMs) : null,
    action: planLacksIt ? "get" : "turn-on",
  };
}

const TICK_STEPS_MS = [
  100,
  200,
  500,
  ...[1, 2, 5, 10, 15, 30].map((seconds) => seconds * SECOND_MS),
  ...[1, 2, 5, 10, 15, 30].map((minutes) => minutes * MINUTE_MS),
  ...[1, 2, 3, 6, 12, 24].map((hours) => hours * HOUR_MS),
];
const MAX_TICKS = 4;

/** Round marks from 0 to just above the highest bar, at most four steps. */
export function axisTicks(maxMs: number): number[] {
  const step =
    TICK_STEPS_MS.find((candidate) => maxMs <= candidate * MAX_TICKS) ??
    Math.ceil(maxMs / MAX_TICKS / DAY_MS) * DAY_MS;
  const count = Math.max(1, Math.ceil(maxMs / step));
  return Array.from({ length: count + 1 }, (_, index) => index * step);
}

/** "0s", "0.5s", "15s", "2m", "1m 30s", "3h". */
export function axisText(ms: number): string {
  if (ms < MINUTE_MS) {
    return `${ms / SECOND_MS}s`;
  }
  const [big, small, bigUnit, smallUnit] =
    ms < HOUR_MS
      ? [MINUTE_MS, SECOND_MS, "m", "s"]
      : ([HOUR_MS, MINUTE_MS, "h", "m"] as const);
  const rest = (ms % big) / small;
  const head = `${Math.floor(ms / big)}${bigUnit}`;
  return rest === 0 ? head : `${head} ${rest}${smallUnit}`;
}
