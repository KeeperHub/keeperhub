// Short wording for a run card's info line ("52m ago · 2 steps"), with its
// times for the tooltip and a spoken form for screen readers.

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

type AgoUnit = "minute" | "hour" | "day" | "week" | "month" | "year";

const SHORT_AGO_UNIT: Record<AgoUnit, string> = {
  minute: "m",
  hour: "h",
  day: "d",
  week: "w",
  month: "mo",
  year: "y",
};

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

// How long ago, in the largest whole unit; null under a minute.
function timeAgoParts(
  date: string | Date,
  now: Date
): { count: number; unit: AgoUnit } | null {
  const seconds = Math.floor((now.getTime() - new Date(date).getTime()) / 1000);
  if (seconds < 60) {
    return null;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return { count: minutes, unit: "minute" };
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return { count: hours, unit: "hour" };
  }
  const days = Math.floor(hours / 24);
  if (days < 7) {
    return { count: days, unit: "day" };
  }
  const weeks = Math.floor(days / 7);
  if (weeks < 4) {
    return { count: weeks, unit: "week" };
  }
  const months = Math.max(1, Math.floor(days / 30));
  if (months < 12) {
    return { count: months, unit: "month" };
  }
  return { count: Math.max(1, Math.floor(days / 365)), unit: "year" };
}

/** ["52m", "ago"], ["5mo", "ago"], ["just now", ""]: the card drops "ago" first when short of room. */
export function shortTimeAgo(
  date: string | Date,
  now: Date = new Date()
): [amount: string, suffix: string] {
  const parts = timeAgoParts(date, now);
  return parts === null
    ? ["just now", ""]
    : [`${parts.count}${SHORT_AGO_UNIT[parts.unit]}`, "ago"];
}

/** "just now", "52 minutes ago", "1 hour ago", for screen readers. */
function spokenTimeAgo(date: string | Date, now: Date = new Date()): string {
  const parts = timeAgoParts(date, now);
  return parts === null ? "just now" : `${plural(parts.count, parts.unit)} ago`;
}

/** "850ms", "2.3s", "40s", "2m 05s", "1h 05m"; always rounded down. */
export function shortDuration(ms: number): string {
  const whole = Math.max(0, Math.floor(ms));
  if (whole < SECOND_MS) {
    return `${whole}ms`;
  }
  if (whole < 10 * SECOND_MS) {
    return `${Math.floor(whole / 100) / 10}s`;
  }
  if (whole < MINUTE_MS) {
    return `${Math.floor(whole / SECOND_MS)}s`;
  }
  if (whole < HOUR_MS) {
    const seconds = Math.floor((whole % MINUTE_MS) / SECOND_MS);
    return `${Math.floor(whole / MINUTE_MS)}m ${twoDigits(seconds)}s`;
  }
  const minutes = Math.floor((whole % HOUR_MS) / MINUTE_MS);
  return `${Math.floor(whole / HOUR_MS)}h ${twoDigits(minutes)}m`;
}

/** What a table cell or a sentence writes for a length: a dash when there is none. */
export function formatDuration(ms: number | null): string {
  return ms === null ? "-" : shortDuration(ms);
}

/** The same for an average: "0.54ms" under 1 ms, and one decimal from a second up to a minute, "12.6s". */
export function formatAverageDuration(ms: number | null): string {
  if (ms !== null && ms > 0 && ms < 1) {
    const floored = Math.floor(ms * 1000) / 1000;
    return floored === 0 ? "<0.001ms" : `${floored}ms`;
  }
  if (ms === null || ms < SECOND_MS || ms >= MINUTE_MS) {
    return formatDuration(ms);
  }
  return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
}

/** "850 milliseconds", "2.3 seconds", "40 seconds", "2 minutes 5 seconds", "1 hour 5 minutes". */
function spokenDuration(ms: number): string {
  const whole = Math.max(0, Math.floor(ms));
  if (whole < SECOND_MS) {
    return plural(whole, "millisecond");
  }
  if (whole < 10 * SECOND_MS) {
    return plural(tenthsOfSecond(whole), "second");
  }
  if (whole < MINUTE_MS) {
    return plural(Math.floor(whole / SECOND_MS), "second");
  }
  const underHour = whole < HOUR_MS;
  const bigMs = underHour ? MINUTE_MS : HOUR_MS;
  const smallMs = underHour ? SECOND_MS : MINUTE_MS;
  const head = plural(Math.floor(whole / bigMs), underHour ? "minute" : "hour");
  const small = Math.floor((whole % bigMs) / smallMs);
  return small === 0
    ? head
    : `${head} ${plural(small, underHour ? "second" : "minute")}`;
}

/** "850ms" or "40.00s" under an hour; "1h 05m 00s" from an hour. */
export function exactDuration(ms: number): string {
  const whole = Math.max(0, Math.floor(ms));
  if (whole < SECOND_MS) {
    return `${whole}ms`;
  }
  if (whole < HOUR_MS) {
    // Cut, not rounded, so just under an hour never reads "3600.00s".
    return `${(Math.floor(whole / 10) / 100).toFixed(2)}s`;
  }
  const minutes = Math.floor((whole % HOUR_MS) / MINUTE_MS);
  const seconds = Math.floor((whole % MINUTE_MS) / SECOND_MS);
  return `${Math.floor(whole / HOUR_MS)}h ${twoDigits(minutes)}m ${twoDigits(seconds)}s`;
}

export function stepCountLabel(count: number): string {
  return plural(count, "step");
}

/** A run's duration column (milliseconds as text) as a number, or null. */
export function parseDurationMs(duration: string | null): number | null {
  if (duration === null) {
    return null;
  }
  const parsed = Number.parseInt(duration, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

/** A run's line: its times as every screen shows them. */
export type RunLine = {
  startedAt: string | Date;
  /** The moment that caused the run; null when it was not recorded. */
  causedAt: string | Date | null;
  state: "started" | "waiting" | "never_started" | "unknown";
  /** Until it started, or until it stopped without a start. */
  startupMs: number | null;
  executionMs: number | null;
  stepCount: number;
};

function tenthsOfSecond(ms: number): number {
  return Math.max(1, Math.floor(ms / 100)) / 10;
}

/** Startup and its parts, always in seconds: "0.1s", "2.3s", "33s", "5m 40s". */
export function startupLength(ms: number): string {
  return ms < SECOND_MS ? `${tenthsOfSecond(ms)}s` : shortDuration(ms);
}

function spokenStartup(ms: number): string {
  return ms < SECOND_MS ? `${tenthsOfSecond(ms)} seconds` : spokenDuration(ms);
}

/** A time in the reader's locale, with its zone. */
function dateWithZone(
  date: string | Date,
  options: { locale?: string; timeZone?: string } = {}
): string {
  return new Intl.DateTimeFormat(options.locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: options.timeZone,
    timeZoneName: "short",
  }).format(new Date(date));
}

/** What follows the first part of the line, in short or spoken words. */
function runLineDetails(run: RunLine, spoken: boolean): string[] {
  const startup = spoken ? spokenStartup : startupLength;
  const length = spoken ? spokenDuration : shortDuration;
  const names = spoken
    ? { startup: "startup", execution: "execution" }
    : { startup: "Startup", execution: "Execution" };
  if (run.state === "waiting") {
    return ["waiting to start"];
  }
  if (run.state === "never_started") {
    return run.startupMs === null
      ? ["never started"]
      : [`never started, stopped after ${startup(run.startupMs)}`];
  }
  const parts: string[] = [];
  if (run.startupMs !== null) {
    parts.push(`${names.startup} ${startup(run.startupMs)}`);
  }
  if (run.executionMs !== null) {
    parts.push(`${names.execution} ${length(run.executionMs)}`);
  }
  if (run.stepCount > 0) {
    parts.push(stepCountLabel(run.stepCount));
  }
  return parts;
}

/** "Triggered 22 Dec 2026, 23:00 GMT+2 · Startup 33s · Execution 900ms · 3 steps". */
export function runLineTitle(
  run: RunLine,
  options: { locale?: string; timeZone?: string } = {}
): string {
  const first = run.causedAt
    ? `Triggered ${dateWithZone(run.causedAt, options)}`
    : `Created ${dateWithZone(run.startedAt, options)}`;
  return [first, ...runLineDetails(run, false)].join(" · ");
}

/** "52 minutes ago, startup 33 seconds, 2 steps", as a screen reader says it. */
export function runLineSpoken(run: RunLine, now: Date = new Date()): string {
  return [spokenTimeAgo(run.startedAt, now), ...runLineDetails(run, true)].join(
    ", "
  );
}
