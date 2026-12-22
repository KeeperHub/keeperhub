/**
 * Condition keys the engine understands. Anything not listed is rejected at
 * compile time rather than silently evaluating to false, so a typo in a policy
 * document is caught when it is saved rather than when it fails to protect
 * something.
 */
export const PolicyConditionKey = {
  USD_VALUE: "usdValue",
  AMOUNT: "amount",
  /** True for approve(max) and setApprovalForAll(true). */
  UNBOUNDED: "unbounded",
  ASSET: "asset",
  COUNTERPARTY: "counterparty",
  SPENDER: "spender",
  RECIPIENT: "recipient",
  CHAIN_ID: "chainId",
  SELECTOR: "selector",
  GAS_PRICE_GWEI: "gasPriceGwei",
  GAS_LIMIT: "gasLimit",
  /** Which trigger started the run: manual, schedule, webhook, event. */
  TRIGGER_TYPE: "triggerType",
  /** Principal kind, so "MCP direct execution is capped" is expressible. */
  ACTOR: "actor",
  /**
   * The acting principal's organization role: owner, admin or member.
   *
   * What "who may create an API key" is actually written against. Derived from
   * the principal at evaluation time rather than supplied by a caller, so it
   * cannot be forgotten or spoofed by one.
   */
  ACTOR_ROLE: "actorRole",
  /** The acting principal's identifier, to name one person or one key. */
  ACTOR_ID: "actorId",
  AUTH_METHOD: "authMethod",
  /** Which wallet mode signs: eoa, safe, safe-role. */
  SIGNER_MODE: "signerMode",
  TIME_WINDOW: "timeWindow",
  DAY_OF_WEEK: "dayOfWeek",
  WORKFLOW_ID: "workflowId",
  WORKFLOW_TAG: "workflowTag",
  /**
   * The project a workflow lives in.
   *
   * The scope that makes a rule about creation expressible: a workflow being
   * created has no id yet, so "who may create a workflow" can only be narrowed
   * by where it is being created.
   */
  PROJECT_ID: "projectId",
  RESOURCE_ID: "resourceId",
  /**
   * The IP the request came from.
   *
   * Ambient, so it constrains every action rather than one kind: "nothing from
   * outside the office network" is one rule, not one per capability.
   */
  SOURCE_IP: "sourceIp",
  /** The host an outbound HTTP call targets. */
  HTTP_HOST: "httpHost",
  /** The full URL an outbound HTTP call targets. */
  HTTP_URL: "httpUrl",
  /** The HTTP method an outbound call uses. */
  HTTP_METHOD: "httpMethod",
} as const;

export type PolicyConditionKey =
  (typeof PolicyConditionKey)[keyof typeof PolicyConditionKey];

/**
 * Prefix marking a condition key as a probabilistic signal.
 *
 * Signal-backed conditions may appear only in `deny`
 * statements. The compiler rejects a document that references one inside an
 * `allow`, which makes "a guess may tighten a decision but never grant one" a
 * property of the document rather than a convention.
 */
export const SIGNAL_CONDITION_PREFIX = "signal." as const;

export const PolicySignalKey = {
  /** Target is not in the ontology, unverified, or recently deployed. */
  CONTRACT_UNKNOWN: "signal.contractUnknown",
  RISK_SCORE: "signal.riskScore",
  ASSET_DEPEGGED: "signal.assetDepegged",
  PROMPT_INJECTION: "signal.promptInjection",
  SPEND_ANOMALY: "signal.spendAnomaly",
} as const;

export type PolicySignalKey =
  (typeof PolicySignalKey)[keyof typeof PolicySignalKey];

export function isSignalConditionKey(key: string): boolean {
  return key.startsWith(SIGNAL_CONDITION_PREFIX);
}

/** Comparison operators available inside a condition. */
export const PolicyOperator = {
  EQ: "eq",
  NEQ: "neq",
  LT: "lt",
  LTE: "lte",
  GT: "gt",
  GTE: "gte",
  IN: "in",
  NOT_IN: "notIn",
  MATCHES: "matches",
  /** IP membership of a CIDR range, e.g. "10.0.0.0/8". */
  IN_CIDR: "inCidr",
  NOT_IN_CIDR: "notInCidr",
  /** Host membership of a domain list, where "*.example.com" covers any subdomain. */
  IN_DOMAIN: "inDomain",
  NOT_IN_DOMAIN: "notInDomain",
} as const;

export type PolicyOperator =
  (typeof PolicyOperator)[keyof typeof PolicyOperator];

/** Assertions checked after an action returns, not before it runs. */
export const PolicyPostconditionKey = {
  /** An approval granted for a step must be back to zero afterwards. */
  RESIDUAL_APPROVAL: "residualApproval",
  /** The value that moved must be the value that was authorized. */
  VALUE_DELTA: "valueDelta",
  RECIPIENT_RECEIVED: "recipientReceived",
  ASSET_MOVED: "assetMoved",
} as const;

export type PolicyPostconditionKey =
  (typeof PolicyPostconditionKey)[keyof typeof PolicyPostconditionKey];
