/**
 * What a statement does when it matches.
 *
 * Allow and deny only. An approval effect was here, and it is gone: a workflow
 * node cannot wait for a person, so it behaved as a deny carrying a message
 * that promised an approver who did not exist. An effect that silently means
 * something other than what it says is worse than not offering it, so it comes
 * back when a run can genuinely be held, not before.
 */
export const PolicyEffect = {
  ALLOW: "allow",
  DENY: "deny",
} as const;

export type PolicyEffect = (typeof PolicyEffect)[keyof typeof PolicyEffect];

/**
 * The outcome of evaluating a request against the org's policy set. Wider than
 * PolicyEffect because "no policy claimed this request" is a distinct outcome
 * from "a statement allowed it", and the two must be distinguishable in the
 * decision log.
 */
export const PolicyOutcome = {
  /** A matching allow statement permitted it. */
  ALLOW: "allow",
  /** No policy declared authority over this request. Recorded, not enforced. */
  UNMANAGED: "unmanaged",
  /** A matching deny statement refused it, or nothing permitted it in scope. */
  DENY: "deny",
} as const;

export type PolicyOutcome = (typeof PolicyOutcome)[keyof typeof PolicyOutcome];

/**
 * Why the engine reached its outcome. Stored on every decision so the log is
 * explainable without re-running evaluation, and so the UI can render a cause
 * rather than a bare verdict.
 */
export const PolicyDecisionReason = {
  /** No policy's `manages` scope matched the request. */
  UNMANAGED: "unmanaged",
  /** An explicit deny statement matched. Deny overrides every other effect. */
  EXPLICIT_DENY: "explicit_deny",
  /** An explicit allow statement matched and its limits were reserved. */
  EXPLICIT_ALLOW: "explicit_allow",
  /** In scope, but no statement permitted it. The allowlist default. */
  NO_MATCHING_ALLOW: "no_matching_allow",
  /** A limit attached to the matching allow had no headroom left. */
  LIMIT_EXCEEDED: "limit_exceeded",
  /** A fact a governing policy needs could not be determined. */
  FACT_UNRESOLVED: "fact_unresolved",
  /**
   * The subject was never given this resource, as opposed to holding it and
   * being refused. The two need different answers: one is a missing grant,
   * usually on a workflow nobody has issued one to, and the other is a rule
   * doing its job. Reporting both as one makes the first look like the second.
   */
  NOT_GRANTED: "not_granted",
  /** The request carried no organization, so no policy set could be loaded. */
  NO_PRINCIPAL: "no_principal",
  /** The policy store was unreachable beyond the stale-serve window. */
  STORE_UNAVAILABLE: "store_unavailable",
  /** The engine itself threw. Never allow on an internal error. */
  ENGINE_ERROR: "engine_error",
  /**
   * The payload spends from a wallet another organization owns. The policy set
   * about to be consulted is not the one that governs those funds, so there is
   * no question this organization's rules could answer.
   */
  CROSS_ORGANIZATION_SENDER: "cross_organization_sender",
  /**
   * Nothing could read what the payload signs. An encoding no decoder claims
   * cannot be judged, and an unreadable request is refused rather than trusted.
   */
  UNDECODABLE_PAYLOAD: "undecodable_payload",
} as const;

export type PolicyDecisionReason =
  (typeof PolicyDecisionReason)[keyof typeof PolicyDecisionReason];

/**
 * Reasons that represent the engine failing rather than a policy refusing.
 * They still deny, but they are operationally distinct: a spike in these is an
 * incident, a spike in EXPLICIT_DENY is a customer tightening their rules.
 */
export const ENGINE_FAILURE_REASONS: readonly PolicyDecisionReason[] = [
  PolicyDecisionReason.NO_PRINCIPAL,
  PolicyDecisionReason.STORE_UNAVAILABLE,
  PolicyDecisionReason.ENGINE_ERROR,
] as const;

export function isEngineFailureReason(reason: PolicyDecisionReason): boolean {
  return ENGINE_FAILURE_REASONS.includes(reason);
}
