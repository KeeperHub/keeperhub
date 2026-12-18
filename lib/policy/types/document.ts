import type {
  PolicyEffect,
  PolicyEnforcementMode,
  PolicyLimitMetric,
  PolicyLimitScope,
  PolicyLimitWindow,
  PolicyPostconditionKey,
} from "../constants";
import type { PolicyCondition, PolicyConditionMap } from "./conditions";

export type PolicyLimit = {
  metric: PolicyLimitMetric;
  window: PolicyLimitWindow;
  /** Decimal string for USD and token amounts, integer for count. */
  max: string;
  scope: PolicyLimitScope;
  /**
   * The asset a token-denominated limit counts. Required for the `token`
   * metric and meaningless for the others, which is enforced at compile time.
   */
  asset?: string;
};

export type PolicyPostcondition = Partial<
  Record<PolicyPostconditionKey, PolicyCondition>
>;

export type PolicyStatement = {
  /** Stable identifier, referenced by decisions so a verdict is explainable. */
  sid: string;
  effect: PolicyEffect;
  /** Capability patterns. See capabilityMatches in ./capabilities. */
  capability: readonly string[];
  /** Resource identifier patterns. See arnMatches in ./arn. */
  resource?: readonly string[];
  counterparty?: readonly string[];
  condition?: PolicyConditionMap;
  limit?: readonly PolicyLimit[];
  postcondition?: PolicyPostcondition;
};

export type PolicyDocument = {
  schemaVersion: string;
  name: string;
  description?: string;
  enforcement: PolicyEnforcementMode;
  /**
   * What this policy claims authority over. Anything no policy claims is
   * unmanaged and passes through untouched; inside a claimed scope the default
   * is deny and the author grants back with allow statements.
   */
  manages: readonly string[];
  statements: readonly PolicyStatement[];
  postconditions?: PolicyPostcondition;
  /**
   * Confirms that a statement granting authority over the policy system itself
   * is intended.
   *
   * Rules about API keys, members, the address book or policy govern the
   * footing every other rule stands on, so the compiler refuses them until the
   * author says out loud that this is deliberate.
   */
  acknowledgeSelfReferential?: boolean;
};

export type OrganizationPolicy = {
  id: string;
  organizationId: string;
  enabled: boolean;
  version: number;
  document: PolicyDocument;
  createdAt: Date;
  updatedAt: Date;
};

// ---------------------------------------------------------------------------
// Compiled form
// ---------------------------------------------------------------------------
