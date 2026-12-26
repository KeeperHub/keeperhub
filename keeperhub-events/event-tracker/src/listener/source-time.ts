const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_AHEAD_MS = 60 * 1000;

/**
 * When an event's block was produced: the log's own time (raw JSON-RPC, hex
 * seconds). Undefined when it is missing or not plausible: some nodes send no
 * time, or 0.
 */
export function eventSourceAt(
  log: object,
  now: number = Date.now(),
): string | undefined {
  const { blockTimestamp } = log as { blockTimestamp?: unknown };
  const logged =
    typeof blockTimestamp === "string"
      ? Number(blockTimestamp) * 1000
      : Number.NaN;
  const plausible = logged >= now - MAX_AGE_MS && logged <= now + MAX_AHEAD_MS;
  return plausible ? new Date(logged).toISOString() : undefined;
}
