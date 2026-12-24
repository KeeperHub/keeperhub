const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_AHEAD_MS = 60 * 1000;

/**
 * When an event's block was produced: the log's own time (raw JSON-RPC, hex
 * seconds) when it is plausible, else when the block reached this tracker.
 * Some nodes send no time, or 0, so it is checked for each log.
 */
export function eventSourceAt(
  log: object,
  arrivedAt: number | undefined,
  now: number = Date.now(),
): string | undefined {
  const { blockTimestamp } = log as { blockTimestamp?: unknown };
  const logged =
    typeof blockTimestamp === "string"
      ? Number(blockTimestamp) * 1000
      : Number.NaN;
  const plausible = logged >= now - MAX_AGE_MS && logged <= now + MAX_AHEAD_MS;
  return isoTime(plausible ? logged : arrivedAt);
}

export function isoTime(epochMs: number | undefined): string | undefined {
  return epochMs === undefined ? undefined : new Date(epochMs).toISOString();
}
