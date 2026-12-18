import { PolicyEffect } from "../constants";

/**
 * Three-valued match. UNKNOWN is not a third boolean for convenience: it is
 * what makes the fail-closed rule expressible, because an allow and a deny
 * must resolve an undeterminable condition in opposite directions.
 */
export const Match = {
  YES: "yes",
  NO: "no",
  UNKNOWN: "unknown",
} as const;

export type Match = (typeof Match)[keyof typeof Match];

/**
 * Resolve a three-valued match against an effect.
 *
 * An allow needs a definite yes: you cannot grant on something you could not
 * determine. A deny treats unknown as a hit: if it cannot be ruled out, refuse.
 * This asymmetry is the fail-closed rule, and it is the only place it lives.
 */
export function matchCounts(match: Match, effect: PolicyEffect): boolean {
  if (match === Match.YES) {
    return true;
  }
  if (match === Match.NO) {
    return false;
  }
  return effect !== PolicyEffect.ALLOW;
}
