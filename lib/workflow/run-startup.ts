import { parseIntervalSeconds } from "@/lib/cron-utils";
import {
  formatDateTimeWithZone,
  formatShortTime,
  tzOffsetMinutes,
} from "@/lib/web3/unix-time-display";
import { measuredDuration, type RunLine } from "./run-line";
import type { RunTimes } from "./startup-times";

/**
 * What an opened run says about its Startup and Execution: names, sentences,
 * parts and lengths. The API's values come from startup-times.ts.
 */

const SECOND_MS = 1000;
/** A Startup from this length on is shown in whole seconds, and so are its parts. */
const WHOLE_SECONDS_FROM_MS = 10 * SECOND_MS;

type RunTrigger = NonNullable<RunTimes["trigger"]>;

/** Partial: a server from before these fields can still answer during a deploy. */
export type RunWithTimes = Partial<RunTimes> & {
  status: string;
  startedAt: string | Date;
  completedAt: string | Date | null;
};

function msOf(date: string | Date): number {
  return new Date(date).getTime();
}

/** The status a run is shown with: Pending until it starts, whatever is stored. */
export function shownRunStatus(run: RunWithTimes): string {
  return run.startState === "waiting" ? "pending" : run.status;
}

/** Refused or skipped, so it was never going to start, or nothing about its start is known. */
function hasNoTimes(run: RunWithTimes): boolean {
  return (
    run.startupMs == null &&
    (run.status === "skipped" ||
      (run.completedAt !== null &&
        run.pickedUpAt == null &&
        run.queueMs == null &&
        run.lowLatencySetting == null))
  );
}

export function hasStartup(run: RunWithTimes): boolean {
  return (
    run.startState === "waiting" ||
    run.startState === "started" ||
    (run.startState === "never_started" && !hasNoTimes(run))
  );
}

export type Latency = "standard" | "low";

/** What the run used; before a start what it can use, and when it never started what was set. */
export function latencyOf(
  run: RunWithTimes,
  planLacksIt: boolean
): Latency | null {
  if (run.startState === "started") {
    if (run.startType === "low-latency") {
      return "low";
    }
    return run.startType === "standard" ? "standard" : null;
  }
  if (!hasStartup(run) || run.lowLatencySetting == null) {
    return null;
  }
  const isBlocked = run.startState === "waiting" && planLacksIt;
  return run.lowLatencySetting && !isBlocked ? "low" : "standard";
}

export const LATENCY_NAMES: Record<Latency, string> = {
  standard: "Standard latency",
  low: "Low latency",
};

const STANDARD_SENTENCES = {
  not_requested: "Low latency was off, so this run used a new runner.",
  none_free: "Low latency was on, but no warm runner was available.",
  org_limited:
    "Low latency was on, but the organization had used all its Low latency runs for that minute.",
  not_entitled: "Low latency was on, but the plan did not include it.",
  unavailable: "Low latency was on, but this KeeperHub has no warm runners.",
  other: "Low latency was on, but it was not possible for this run.",
} as const;

/** Why a standard start was one; without a reason Low latency did not apply. */
function standardSentence(run: RunWithTimes): string {
  if (run.lowLatencyFallbackReason) {
    return STANDARD_SENTENCES[run.lowLatencyFallbackReason];
  }
  if (CALLED.includes(run.trigger)) {
    return "Runs started by hand, by a webhook or through the API do not use Low latency.";
  }
  return "This run used a new runner.";
}

/** The sentence under the latency; null when nothing is known. */
export function startupSentence(
  run: RunWithTimes,
  planLacksIt: boolean
): string | null {
  if (run.startState === "started") {
    if (run.startType === "low-latency") {
      return "Low latency was on, so this run used a warm runner.";
    }
    if (run.startType === "in-process") {
      return "This run did not need a runner, so Low latency does not apply.";
    }
    return run.startType === "standard" ? standardSentence(run) : null;
  }
  if (latencyOf(run, planLacksIt) === null) {
    return null;
  }
  const wasOn = run.lowLatencySetting === true;
  if (run.startState === "never_started") {
    return `Low latency was ${wasOn ? "on, but" : "off, and"} this run stopped before it started.`;
  }
  if (!wasOn) {
    return "Low latency was off, so this run will use a new runner.";
  }
  return planLacksIt
    ? "Low latency was on, but the plan does not include it."
    : "Low latency was on. This run uses a warm runner if one is available.";
}

export type StartupOffer = "turn-on" | "get";

/** What an opened run offers for a slow Runner start; null when nothing would help. */
export function startupOffer(
  run: RunWithTimes,
  context: {
    /** False until the plan is known. */
    isPlanKnown: boolean;
    hasBilling: boolean;
    planLacksIt: boolean;
    /** The setting now; null when the trigger has none or the reader cannot change it. */
    settingToday: Latency | null;
  }
): StartupOffer | null {
  const { isPlanKnown, hasBilling, planLacksIt, settingToday } = context;
  // Null: Low latency does not apply. Without billing, whether there are warm
  // runners is only known once a run has started.
  const couldHelpWaiting =
    hasBilling &&
    (run.lowLatencySetting === false ||
      (run.lowLatencySetting === true && planLacksIt));
  const couldHelp =
    (run.startState === "waiting" && couldHelpWaiting) ||
    (run.startState === "started" &&
      (run.lowLatencyFallbackReason === "not_requested" ||
        run.lowLatencyFallbackReason === "not_entitled") &&
      (run.runnerStartMs == null || run.runnerStartMs >= SECOND_MS));
  if (!(couldHelp && isPlanKnown) || settingToday === null) {
    return null;
  }
  if (planLacksIt) {
    return "get";
  }
  return settingToday === "standard" ? "turn-on" : null;
}

const SLOW_RUNNER_START_MS = 5 * SECOND_MS;

/** Whether the offer also shows while Startup is closed: never on a run that failed. */
export function showsOfferClosed(run: RunWithTimes): boolean {
  return (
    run.status === "success" &&
    run.runnerStartMs != null &&
    run.runnerStartMs >= SLOW_RUNNER_START_MS
  );
}

const CAUSES: Record<RunTrigger, string> = {
  schedule: "Triggered by schedule",
  block: "Triggered by block",
  slot: "Triggered by slot",
  "missed-slot": "Triggered by missed block",
  event: "Triggered by event",
  price: "Triggered by price update",
  webhook: "Triggered by webhook",
  api: "Triggered by API",
  manual: "Triggered manually",
};

/** "Triggered by block 26,688,466". */
export function runCause(run: RunWithTimes): string {
  if (!run.trigger) {
    return "Triggered";
  }
  const cause = CAUSES[run.trigger] ?? "Triggered";
  return run.blockNumber == null || run.trigger === "missed-slot"
    ? cause
    : `${cause} ${run.blockNumber.toLocaleString("en-US")}`;
}

/** The moment that caused the run; its creation when that is not known. */
export function causedAt(run: RunWithTimes): number {
  return msOf(run.sourceAt ?? run.startedAt);
}

/** Whether causedAt is the real moment: a called run is created when it is triggered. */
function knowsCause(run: RunWithTimes): boolean {
  return run.sourceAt != null || CALLED.includes(run.trigger);
}

/** "Dec 22, 2026, 23:00:00 GMT+2", in the reader's zone; "created Dec 22, ..." when the cause's time is not known. */
export function causedAtText(
  run: RunWithTimes,
  options?: { timeZone?: string }
): string {
  const at = formatDateTimeWithZone(causedAt(run) / SECOND_MS, {
    ...options,
    locale: "en-US",
  });
  return knowsCause(run) ? at : `created ${at}`;
}

/** "23:00:33", in the reader's zone. */
export function clockTime(ms: number): string {
  return formatShortTime(ms / SECOND_MS, {
    now: new Date(ms),
    withSeconds: true,
  });
}

/**
 * "In the schedule's current time zone: 16:00:00, New York" when that zone's
 * clock differed from the reader's at that moment; null otherwise.
 */
export function scheduleTimeNote(
  run: RunWithTimes,
  triggerConfig: Record<string, unknown> | undefined,
  readerZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone
): string | null {
  if (
    run.trigger !== "schedule" ||
    triggerConfig?.triggerType !== "Schedule" ||
    !triggerConfig.scheduleCron
  ) {
    return null;
  }
  const zone = triggerConfig.scheduleTimezone || "UTC";
  if (typeof zone !== "string") {
    return null;
  }
  const at = new Date(Math.floor(causedAt(run) / SECOND_MS) * SECOND_MS);
  try {
    // An interval ("every 5 minutes") wins over a cron and has no zone.
    if (parseIntervalSeconds(triggerConfig.scheduleIntervalSeconds) !== null) {
      return null;
    }
    if (tzOffsetMinutes(at, zone) === tzOffsetMinutes(at, readerZone)) {
      return null;
    }
    const day = (timeZone: string): string =>
      new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        timeZone,
      }).format(at);
    const time = formatShortTime(at.getTime() / SECOND_MS, {
      now: at,
      withSeconds: true,
      timeZone: zone,
    });
    const date = day(zone) === day(readerZone) ? "" : `${day(zone)}, `;
    const city = zone.split("/").at(-1)?.replaceAll("_", " ");
    return `In the schedule's current time zone: ${date}${time}, ${city}`;
  } catch {
    // A zone this browser does not know.
    return null;
  }
}

type Moments = {
  /** The run's creation when the real moment is not known. */
  source: number;
  created: number;
  /** Null while in the queue, or when it was not recorded. */
  picked: number | null;
  end: number | null;
};

function momentsOf(run: RunWithTimes, now: number): Moments {
  const created = msOf(run.startedAt);
  const source = created - (run.triggerDelayMs ?? 0);
  const picked = run.queueMs == null ? null : created + run.queueMs;
  if (run.startState === "waiting") {
    return {
      source,
      created,
      picked,
      end: Math.max(now, picked ?? created),
    };
  }
  return { source, created, picked, end: endOf(run, source, created) };
}

/** When it started, or stopped without a start; also when its whole Startup is not known. */
function endOf(
  run: RunWithTimes,
  source: number,
  created: number
): number | null {
  if (run.startupMs != null) {
    return source + run.startupMs;
  }
  const stopped =
    run.startState === "started" ? run.executionStartedAt : run.completedAt;
  const end = stopped == null ? null : msOf(stopped);
  return end !== null && end >= created ? end : null;
}

function wholeSeconds(ms: number): number {
  return Math.floor(ms / SECOND_MS) * SECOND_MS;
}

/**
 * The parts' lengths as shown. In whole seconds, what cutting them leaves goes
 * to the longest part, where it matters least, so they add up to the total; not
 * while one counts, or a finished part would change. A part under a second
 * keeps its real length: it would read as nothing, or as a full second.
 */
function shownLengths(lengths: number[], isCounting: boolean): number[] {
  const total = lengths.reduce((sum, ms) => sum + ms, 0);
  if (total < WHOLE_SECONDS_FROM_MS) {
    return lengths;
  }
  const shown = lengths.map((ms) => (ms < SECOND_MS ? ms : wholeSeconds(ms)));
  if (!isCounting) {
    const longest = lengths.indexOf(Math.max(...lengths));
    const others = shown.reduce((sum, ms) => sum + ms, 0) - shown[longest];
    shown[longest] = Math.max(
      shown[longest],
      wholeSeconds(wholeSeconds(total) - others)
    );
  }
  return shown;
}

/** The Startup every screen shows, in milliseconds; null when it is not known. */
export function shownStartupMs(run: RunWithTimes, now: number): number | null {
  const { source, end } = momentsOf(run, now);
  const knowsSource =
    run.triggerDelayMs != null || CALLED.includes(run.trigger);
  if (!(hasStartup(run) && knowsSource) || end === null) {
    return null;
  }
  const length = end - source;
  return length < WHOLE_SECONDS_FROM_MS ? length : wholeSeconds(length);
}

type StartupPartName = "Trigger delay" | "Queue" | "Runner start";

const STARTUP_PART_HELP: Record<StartupPartName, string> = {
  "Trigger delay": "Time until KeeperHub created the run.",
  Queue: "Time until KeeperHub picked the run up.",
  "Runner start": "Time until the runner was ready to work.",
};

/** What a part means, and for the Trigger delay why it is long or missing. */
export function startupPartHelp(
  name: StartupPartName,
  run: RunWithTimes
): string {
  const help = STARTUP_PART_HELP[name];
  if (name !== "Trigger delay") {
    return help;
  }
  if (run.triggerDelayMs == null) {
    return CALLED.includes(run.trigger)
      ? help
      : `${help} It is not known for this run, so its whole Startup is not known either.`;
  }
  return run.trigger === "schedule"
    ? `${help} A schedule set to "Every N minutes" can wait up to a minute.`
    : help;
}

export type StartupPart = {
  name: StartupPartName;
} & (
  | {
      /** When it began, its length and its place in the whole, from 0 to 1. */
      at: number;
      lengthMs: number;
      from: number;
      to: number;
      state: "done" | "counting" | "stopped";
    }
  | { word: string }
);

const CALLED: readonly (RunTrigger | null | undefined)[] = [
  "manual",
  "webhook",
  "api",
];

/** Trigger delay, Queue and Runner start: always all three, in this order. */
export function startupParts(run: RunWithTimes, now: number): StartupPart[] {
  const { source, created, picked, end } = momentsOf(run, now);
  const part = (
    name: StartupPartName,
    from: number,
    to: number,
    state: "done" | "counting" | "stopped"
  ): StartupPart => {
    const total = Math.max(1, (end ?? to) - source);
    return {
      name,
      at: from,
      lengthMs: to - from,
      from: (from - source) / total,
      to: Math.min(1, (to - source) / total),
      state,
    };
  };
  const word = (name: StartupPartName, text: string): StartupPart => ({
    name,
    word: text,
  });
  const waiting = run.startState === "waiting";
  const neverStarted = run.startState === "never_started";
  const wasPicked = run.pickedUpAt != null;
  const called = CALLED.includes(run.trigger);

  let delay = word("Trigger delay", called ? "None" : "Not recorded");
  if (run.triggerDelayMs != null) {
    delay = part("Trigger delay", source, created, "done");
  }

  let queue = word("Queue", "Not recorded");
  if (picked !== null) {
    // In-process, the queue lasts until the start.
    const stopped =
      neverStarted && (!wasPicked || run.startType === "in-process");
    queue = part("Queue", created, picked, stopped ? "stopped" : "done");
  } else if (waiting && !wasPicked && end !== null) {
    queue = part("Queue", created, end, "counting");
  }

  // A run can be created only when it is picked up, a moment after the pickup.
  const pickedUpAt = run.pickedUpAt == null ? null : msOf(run.pickedUpAt);
  const runnerFrom =
    pickedUpAt !== null && (waiting || run.runnerStartMs != null)
      ? Math.max(pickedUpAt, created)
      : null;

  const noRunner =
    run.startType === "in-process" ||
    (called && run.startType == null && !wasPicked);
  let runner = word("Runner start", "Not recorded");
  if (noRunner) {
    runner = word("Runner start", "Not needed");
  } else if (runnerFrom !== null && end !== null) {
    let state: "done" | "counting" | "stopped" = "done";
    if (waiting) {
      state = "counting";
    } else if (neverStarted) {
      state = "stopped";
    }
    runner = part("Runner start", runnerFrom, end, state);
  } else if (waiting) {
    runner = word("Runner start", "Not yet");
  } else if (neverStarted && picked !== null && !wasPicked) {
    runner = word("Runner start", "Never started");
  }
  const parts = [delay, queue, runner];
  const timed = parts.filter((entry) => "lengthMs" in entry);
  const lengths = shownLengths(
    timed.map((entry) => entry.lengthMs),
    waiting
  );
  for (const [i, entry] of timed.entries()) {
    entry.lengthMs = lengths[i];
  }
  return parts;
}

/** The time beside the Execution heading, in words or as a length. */
export function executionValue(run: RunWithTimes, now: number): string {
  if (run.startState === "waiting") {
    return "Not yet";
  }
  if (run.startState === "never_started") {
    return "Never started";
  }
  if (run.executionMs != null) {
    return measuredDuration(run.executionMs);
  }
  if (!(isExecuting(run) && run.executionStartedAt)) {
    return "-";
  }
  const soFar = now - msOf(run.executionStartedAt);
  return soFar < 0 ? "Not yet" : measuredDuration(soFar);
}

function isExecuting(run: RunWithTimes): boolean {
  return (
    run.startState === "started" &&
    run.status === "running" &&
    run.executionMs == null
  );
}

/** Whether a time of this run still counts up. */
export function isCounting(run: RunWithTimes): boolean {
  return run.startState === "waiting" || isExecuting(run);
}

const LINE_STATES: Partial<Record<string, RunLine["state"]>> = {
  started: "started",
  waiting: "waiting",
  never_started: "never_started",
};

/** The run as its card's line, tooltip and spoken text describe it. */
export function runLineOf(run: RunWithTimes, stepCount: number): RunLine {
  const known = hasStartup(run);
  return {
    startedAt: run.startedAt,
    causedAt: knowsCause(run) ? new Date(causedAt(run)) : null,
    state: (known && LINE_STATES[run.startState ?? ""]) || "unknown",
    startupMs:
      run.startState === "waiting" ? null : shownStartupMs(run, Date.now()),
    executionMs: run.executionMs ?? null,
    stepCount,
  };
}
