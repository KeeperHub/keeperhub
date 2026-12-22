/**
 * Where a fact came from, which decides whether it may be used to grant.
 *
 * A WORKFLOW_DERIVED fact is one the workflow itself produced: an upstream
 * node's output, a resolved template, a webhook body, a trigger payload. It can
 * be influenced by whoever controls that upstream data, so it may only ever
 * tighten a decision. Enforced at policy-compile time, not at evaluation.
 */
export const FactProvenance = {
  /** Chain state, a price oracle, the ontology, or the org's own configuration. */
  AUTHORITATIVE: "authoritative",
  /** Produced by the workflow under evaluation. Never sufficient to allow. */
  WORKFLOW_DERIVED: "workflow_derived",
} as const;

export type FactProvenance =
  (typeof FactProvenance)[keyof typeof FactProvenance];

/**
 * Three-valued fact state. ABSENT and UNKNOWN are deliberately distinct: a
 * transfer has no spender (absent), while a transfer whose recipient is still an
 * unresolved template has an unknown one. Both are treated as most-restrictive,
 * but only UNKNOWN indicates the engine could not determine something it should
 * have been able to.
 */
export const FactState = {
  KNOWN: "known",
  ABSENT: "absent",
  UNKNOWN: "unknown",
} as const;

export type FactState = (typeof FactState)[keyof typeof FactState];
