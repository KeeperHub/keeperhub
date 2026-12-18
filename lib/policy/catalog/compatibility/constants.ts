export const CompatibilitySeverity = {
  /**
   * The statement, or the whole of one of its sections, grants nothing. AWS
   * treats this as blocking because the author almost certainly meant
   * something else.
   */
  ERROR: "error",
  /** Part of the statement matches nothing. The rest still applies. */
  WARNING: "warning",
  /** Well-formed and enforceable, but worth a second look. */
  SECURITY: "security",
} as const;

export type CompatibilitySeverity =
  (typeof CompatibilitySeverity)[keyof typeof CompatibilitySeverity];

export const CompatibilityCode = {
  SELECTOR_NOT_ON_CONTRACT: "selector-not-on-contract",
  CAPABILITY_MISMATCH: "capability-mismatch",
  RESOURCE_MATCHES_NO_SELECTOR: "resource-matches-no-selector",
  IMPLEMENTATION_NOT_PROXY: "implementation-not-proxy",
  CONDITION_BINDS_NOTHING: "condition-binds-nothing",
  LIMIT_BINDS_NOTHING: "limit-binds-nothing",
  UNLIMITED_VALUE_ALLOW: "unlimited-value-allow",
  STATEMENT_MATCHES_NOTHING: "statement-matches-nothing",
  CHAIN_MISMATCH: "chain-mismatch",
  CONTRACT_UNVERIFIED: "contract-unverified",
  SELECTOR_COLLISION: "selector-collision",
  DISPATCHER_PERMITTED: "dispatcher-permitted",
} as const;

export type CompatibilityCode =
  (typeof CompatibilityCode)[keyof typeof CompatibilityCode];
