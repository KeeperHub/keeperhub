/** How a run got its runner (workflow_executions.start_type). */
export const START_TYPES = ["low-latency", "standard", "in-process"] as const;
export type StartType = (typeof START_TYPES)[number];

/**
 * Why a standard start was not a Low latency one. `not_requested`: it could
 * have been, but the setting is off. Null: Low latency does not apply.
 */
export const START_FALLBACK_REASONS = [
  "none_free",
  "org_limited",
  "not_entitled",
  "unavailable",
  "other",
  "not_requested",
] as const;
export type StartFallbackReason = (typeof START_FALLBACK_REASONS)[number];

function oneOf<T extends string>(
  values: readonly T[],
  value: unknown
): T | undefined {
  return values.find((known) => known === value);
}

export function readStartType(value: unknown): StartType | undefined {
  return oneOf(START_TYPES, value);
}

export function readStartFallbackReason(
  value: unknown
): StartFallbackReason | undefined {
  return oneOf(START_FALLBACK_REASONS, value);
}
