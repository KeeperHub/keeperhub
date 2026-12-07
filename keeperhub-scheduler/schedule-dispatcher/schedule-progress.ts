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

const FALLBACK_MARGIN_MS = 30_000;

/**
 * Furthest back a new leader's first pass reaches, and its lookback when no
 * finished window was handed off: a lapsed lease plus one missed tick plus
 * margin. Re-dispatching a slot is a no-op thanks to its dispatch key.
 */
export const FALLBACK_LOOKBACK_MS =
  DEFAULT_LEASE_DURATION_SECONDS * 1000 + TICK_INTERVAL_MS + FALLBACK_MARGIN_MS;

// A later pass reaches one tick further, so a single failed pass is retried
// in full while a longer outage is skipped rather than replayed.
const MAX_CATCH_UP_MS = FALLBACK_LOOKBACK_MS + TICK_INTERVAL_MS;

/**
 * Parse the handed-off progress. Returns null, so the pass uses the fallback
 * lookback, when it is missing, malformed or in the future.
 */
export function parseScheduleProgress(
  raw: string | undefined,
  now: Date,
): Date | null {
  if (!raw) {
    console.log(
      `[Dispatcher] No handed-off schedule progress; looking back ${FALLBACK_LOOKBACK_MS / 1000}s`,
    );
    return null;
  }

  const handedOff = new Date(raw);
  const handedOffMs = handedOff.getTime();
  if (!Number.isFinite(handedOffMs) || handedOff.toISOString() !== raw) {
    console.warn(
      `[Dispatcher] Ignoring malformed schedule progress "${raw}"; looking back ${FALLBACK_LOOKBACK_MS / 1000}s`,
    );
    return null;
  }
  if (handedOffMs > now.getTime()) {
    console.warn(
      `[Dispatcher] Ignoring schedule progress ${raw} in the future; looking back ${FALLBACK_LOOKBACK_MS / 1000}s`,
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

function clampWindowStart(from: Date, now: Date, limitMs: number): Date {
  const earliest = new Date(now.getTime() - limitMs);
  if (from >= earliest) {
    return from;
  }
  console.warn(
    `[Dispatcher] Catch-up capped at ${limitMs / 1000}s; skipping occurrences in (${from.toISOString()}, ${earliest.toISOString()}]`,
  );
  return earliest;
}

/** First window start for a new leader: the handed-off progress, clamped to the lookback. */
export function takeoverWindowStart(handedOff: Date | null, now: Date): Date {
  const lookbackStart = new Date(now.getTime() - FALLBACK_LOOKBACK_MS);
  return clampWindowStart(
    handedOff ?? lookbackStart,
    now,
    FALLBACK_LOOKBACK_MS,
  );
}

/** Clamp a later pass's window start, logging the occurrences skipped. */
export function capCatchUp(from: Date, now: Date): Date {
  return clampWindowStart(from, now, MAX_CATCH_UP_MS);
}
