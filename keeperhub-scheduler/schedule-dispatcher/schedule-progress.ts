/**
 * Schedule progress handoff
 *
 * The end of the last dispatch window the leader finished, stored as an
 * annotation on the leader-election Lease. The leader writes it with every
 * renew and the next leader reads it on acquire, so its first pass covers the
 * handover gap instead of dropping the occurrences due inside it.
 */

import { DEFAULT_LEASE_DURATION_SECONDS } from "../lib/leader-election.js";

/** Lease annotation holding the ISO end of the last finished dispatch window. */
export const SCHEDULE_PROGRESS_ANNOTATION = "keeperhub.io/schedule-progress";

/** Dispatch passes run once per wall-clock minute. */
export const TICK_INTERVAL_MS = 60_000;

const CATCH_UP_MARGIN_MS = 30_000;

/**
 * How far a window may reach back: from a new leader's first pass, and from a
 * term's last attempted pass. A lapsed lease plus two ticks plus margin, so a
 * handover and one failed pass are covered in full while a long outage is not
 * replayed. Re-dispatching a slot is a no-op thanks to its dispatch key.
 */
const CATCH_UP_LIMIT_MS =
  DEFAULT_LEASE_DURATION_SECONDS * 1000 +
  2 * TICK_INTERVAL_MS +
  CATCH_UP_MARGIN_MS;

/**
 * Parse the handed-off progress. Returns null, so the first pass uses the full
 * catch-up lookback, when it is missing, malformed or in the future.
 */
export function parseScheduleProgress(
  raw: string | undefined,
  now: Date,
): Date | null {
  if (!raw) {
    console.log(
      `[Dispatcher] No handed-off schedule progress; looking back ${CATCH_UP_LIMIT_MS / 1000}s`,
    );
    return null;
  }

  const handedOff = new Date(raw);
  const handedOffMs = handedOff.getTime();
  if (!Number.isFinite(handedOffMs) || handedOff.toISOString() !== raw) {
    console.warn(
      `[Dispatcher] Ignoring malformed schedule progress "${raw}"; looking back ${CATCH_UP_LIMIT_MS / 1000}s`,
    );
    return null;
  }
  if (handedOffMs > now.getTime()) {
    console.warn(
      `[Dispatcher] Ignoring schedule progress ${raw} in the future; looking back ${CATCH_UP_LIMIT_MS / 1000}s`,
    );
    return null;
  }

  const gapSeconds = (now.getTime() - handedOffMs) / 1000;
  const message = `[Dispatcher] Resuming from ${raw}, handover gap ${gapSeconds.toFixed(1)}s`;
  if (gapSeconds * 1000 > TICK_INTERVAL_MS) {
    console.warn(message);
  } else {
    console.log(message);
  }
  return handedOff;
}

function clampWindowStart(from: Date, earliest: Date): Date {
  if (from >= earliest) {
    return from;
  }
  console.warn(
    `[Dispatcher] Catch-up capped at ${CATCH_UP_LIMIT_MS / 1000}s; skipping occurrences in (${from.toISOString()}, ${earliest.toISOString()}]`,
  );
  return earliest;
}

/** First window start for a new leader: the handed-off progress, clamped to the limit. */
export function takeoverWindowStart(handedOff: Date | null, now: Date): Date {
  const earliest = new Date(now.getTime() - CATCH_UP_LIMIT_MS);
  return handedOff ? clampWindowStart(handedOff, earliest) : earliest;
}

/**
 * Window start for a pass. Only a run of two or more failed passes is
 * bounded, relative to the last attempt rather than the wall clock, so a
 * single failure is retried in full however slow the pass before it was.
 */
export function passWindowStart(
  windowStart: Date,
  attemptedThrough: Date | null,
  consecutiveFailures: number,
): Date {
  if (consecutiveFailures < 2 || !attemptedThrough) {
    return windowStart;
  }
  return clampWindowStart(
    windowStart,
    new Date(attemptedThrough.getTime() - CATCH_UP_LIMIT_MS),
  );
}
