/** What a limit counts. */
export const PolicyLimitMetric = {
  /** Cumulative USD value, so a limit spans assets and chains. */
  USD: "usd",
  /**
   * Cumulative amount of one named asset, in that asset's own units.
   *
   * Denominating in the token rather than in dollars removes the oracle from
   * the decision, which matters when the point of the rule is "at most 100k
   * USDC" rather than "at most $100k of whatever this is worth today".
   */
  TOKEN: "token",
  /** Number of matching actions, which catches a thrashing agent. */
  COUNT: "count",
} as const;

export type PolicyLimitMetric =
  (typeof PolicyLimitMetric)[keyof typeof PolicyLimitMetric];

/**
 * Limit windows. Discrete rather than rolling, matching how onchain allowance
 * refills work, so a limit stays expressible if it is ever compiled to a
 * backend that only supports discrete periods.
 */
export const PolicyLimitWindow = {
  HOUR: "1h",
  DAY: "1d",
  WEEK: "7d",
  MONTH: "30d",
} as const;

export type PolicyLimitWindow =
  (typeof PolicyLimitWindow)[keyof typeof PolicyLimitWindow];

export const POLICY_LIMIT_WINDOW_SECONDS: Readonly<
  Record<PolicyLimitWindow, number>
> = {
  [PolicyLimitWindow.HOUR]: 3600,
  [PolicyLimitWindow.DAY]: 86_400,
  [PolicyLimitWindow.WEEK]: 604_800,
  [PolicyLimitWindow.MONTH]: 2_592_000,
} as const;

/** What a limit is counted against. */
export const PolicyLimitScope = {
  ORGANIZATION: "organization",
  WORKFLOW: "workflow",
  PRINCIPAL: "principal",
} as const;

export type PolicyLimitScope =
  (typeof PolicyLimitScope)[keyof typeof PolicyLimitScope];
