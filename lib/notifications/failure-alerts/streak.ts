import {
  INSUFFICIENT_BALANCE_PATTERN,
  isWalletBusyFailure,
} from "@/lib/errors/classify";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { isFundingShortfall } from "@/lib/errors/funding-shortfall";
import { ErrorCategory } from "@/lib/logging";
import { MIN_TIME_RULE_FAILURES, OUT_OF_FUNDS_THRESHOLD } from "./constants";

// Streaks: error counts, success ends it; other statuses, unfinished runs,
// our own platform errors and runs started by a person are stepped over.

export type StreakRun = {
  id: string;
  status: string;
  triggerSource: string | null;
  credentialType: string | null;
  startedAt: Date;
  completedAt: Date | null;
  error: string | null;
  errorType: string | null;
  errorCategory: string | null;
  billable: boolean | null;
  // Dispatched while the skip_if_running switch was off (workflow_executions.skip_switch_off).
  skipSwitchOff: boolean | null;
};

/** Our own platform failed the run: not the workflow's fault, so it is as if it never ran. */
function isPlatformError(
  run: Pick<StreakRun, "status" | "errorType">
): boolean {
  return run.status === "error" && run.errorType === ExecutionErrorType.SYSTEM;
}

/** Refused before it started (REFUSED_RUN_SQL): not a run, so not a failure either. */
export function isRefusedRun(
  run: Pick<StreakRun, "status" | "errorCategory" | "billable">
): boolean {
  return (
    run.status === "skipped" ||
    (run.status === "error" &&
      run.errorCategory === ErrorCategory.BILLING &&
      run.billable === false)
  );
}

/** Let through by the skip_if_running switch and only found the wallet busy: the override's cost, billed or not. */
function isSwitchOffBusyRun(
  run: Pick<StreakRun, "skipSwitchOff" | "status" | "error">
): boolean {
  return (
    run.skipSwitchOff === true &&
    run.status === "error" &&
    isWalletBusyFailure(run.error)
  );
}

/** Runs every streak steps over: a person's, our platform's errors, refusals and switch-off busy runs. */
function steppedOver(run: StreakRun): boolean {
  return (
    !isAutomatedRun(run) ||
    isPlatformError(run) ||
    isRefusedRun(run) ||
    isSwitchOffBusyRun(run)
  );
}

/** "manual" also covers API calls; only a browser session is a person. */
export function isAutomatedRun(
  run: Pick<StreakRun, "triggerSource" | "credentialType">
): boolean {
  if (run.triggerSource !== "manual") {
    return true;
  }
  return Boolean(run.credentialType && run.credentialType !== "session");
}

type StreakSummary = {
  /** Consecutive automated failures, newest first, since the last success. */
  failures: number;
  firstFailedAt: Date | null;
  lastFailedAt: Date | null;
  lastFailedRunId: string | null;
  lastError: string | null;
  /** The newest automated success, when it is newer than every failure. */
  latestSuccessRunId: string | null;
  /** The window held only failures, so the streak may be longer than counted. */
  truncated: boolean;
  /** Newest failures in a row that were the wallet unable to pay. */
  outOfFunds: number;
};

/** The chain or our pre-send check refused it: the wallet holds less than this run needs. */
export function isOutOfFunds(error: string | null): boolean {
  return Boolean(
    error &&
      (isFundingShortfall(error) ||
        INSUFFICIENT_BALANCE_PATTERN.test(error.trim()))
  );
}

/** Summarise the current streak; `countingSince` keeps old history from alerting. */
export function summarizeStreak(
  runsNewestFirst: readonly StreakRun[],
  countingSince: Date | null,
  windowSize: number
): StreakSummary {
  const summary: StreakSummary = {
    failures: 0,
    firstFailedAt: null,
    lastFailedAt: null,
    lastFailedRunId: null,
    lastError: null,
    latestSuccessRunId: null,
    truncated: false,
    outOfFunds: 0,
  };
  let fundingRun = true;

  let ended = false;
  for (const run of runsNewestFirst) {
    const finishedAt = run.completedAt ?? run.startedAt;
    if (countingSince && finishedAt < countingSince) {
      ended = true;
      break;
    }
    if (steppedOver(run)) {
      continue;
    }
    if (run.status === "success") {
      if (summary.failures === 0) {
        summary.latestSuccessRunId = run.id;
      }
      ended = true;
      break;
    }
    if (run.status !== "error") {
      continue;
    }
    summary.failures += 1;
    fundingRun = fundingRun && isOutOfFunds(run.error);
    if (fundingRun) {
      summary.outOfFunds += 1;
    }
    if (summary.lastFailedAt === null) {
      summary.lastFailedAt = finishedAt;
      summary.lastFailedRunId = run.id;
      summary.lastError = run.error;
    }
    summary.firstFailedAt = run.startedAt;
  }

  summary.truncated =
    !ended && runsNewestFirst.length >= windowSize && summary.failures > 0;
  return summary;
}

/** The newest counted runs all ended not landed: their bundles keep missing. */
type NotLandingStreak = {
  count: number;
  firstFailedAt: Date;
  lastFailedAt: Date;
  lastRunId: string;
  lastError: string | null;
};

// A finished run that landed what it sent, or failed: either way not a miss.
const ENDS_NOT_LANDING: ReadonlySet<string> = new Set(["success", "error"]);

/**
 * Not landed runs in a row, newest first, when there are at least `threshold`;
 * else null. Steps over what summarizeStreak steps over; a success or an
 * error ends it.
 */
export function summarizeNotLanding(
  runsNewestFirst: readonly StreakRun[],
  countingSince: Date | null,
  threshold: number
): NotLandingStreak | null {
  let newest: { run: StreakRun; finishedAt: Date } | undefined;
  let first: StreakRun | undefined;
  let count = 0;
  for (const run of runsNewestFirst) {
    const finishedAt = run.completedAt ?? run.startedAt;
    if (countingSince && finishedAt < countingSince) {
      break;
    }
    if (steppedOver(run)) {
      continue;
    }
    if (ENDS_NOT_LANDING.has(run.status)) {
      break;
    }
    if (run.status !== "not_landed") {
      continue;
    }
    newest ??= { run, finishedAt };
    first = run;
    count += 1;
  }
  if (!(newest && first) || count < threshold) {
    return null;
  }
  return {
    count,
    firstFailedAt: first.startedAt,
    lastFailedAt: newest.finishedAt,
    lastRunId: newest.run.id,
    lastError: newest.run.error,
  };
}

/**
 * The newest counted run from `since` on, when it landed or failed; null
 * while the newest is still not landed (an older run re-settled late does
 * not end the streak).
 */
export function landedSince(
  runsNewestFirst: readonly StreakRun[],
  since: Date
): StreakRun | null {
  for (const run of runsNewestFirst) {
    if (run.startedAt < since) {
      return null;
    }
    if (steppedOver(run)) {
      continue;
    }
    if (run.status === "not_landed") {
      return null;
    }
    if (ENDS_NOT_LANDING.has(run.status)) {
      return run;
    }
  }
  return null;
}

type StreakDecision =
  | { kind: "none" }
  | { kind: "open"; by: "count" | "time" | "funding" }
  | { kind: "resolve" }
  | { kind: "recheck"; at: Date };

/** What the evaluator should do, given the streak and any open incident. */
export function decide(params: {
  summary: StreakSummary;
  threshold: number;
  timeLimitMinutes: number | null;
  hasOpenIncident: boolean;
  now: Date;
}): StreakDecision {
  const { summary, threshold, timeLimitMinutes, hasOpenIncident, now } = params;

  if (summary.failures === 0) {
    return hasOpenIncident && summary.latestSuccessRunId
      ? { kind: "resolve" }
      : { kind: "none" };
  }
  if (hasOpenIncident) {
    return { kind: "none" };
  }
  if (summary.failures >= threshold) {
    return { kind: "open", by: "count" };
  }
  if (summary.outOfFunds >= OUT_OF_FUNDS_THRESHOLD) {
    return { kind: "open", by: "funding" };
  }
  // The time rule never fires on a single failure.
  if (
    timeLimitMinutes &&
    summary.firstFailedAt &&
    summary.failures >= MIN_TIME_RULE_FAILURES
  ) {
    const dueAt = new Date(
      summary.firstFailedAt.getTime() + timeLimitMinutes * 60 * 1000
    );
    return dueAt <= now
      ? { kind: "open", by: "time" }
      : { kind: "recheck", at: dueAt };
  }
  return { kind: "none" };
}
