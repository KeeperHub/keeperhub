import {
  PolicyConditionKey,
  PolicyEffect,
  PolicyLimitMetric,
  PolicyLimitScope,
  PolicyLimitWindow,
  PolicyOperator,
} from "../constants";

export const CONDITION_KEYS: ReadonlySet<string> = new Set(
  Object.values(PolicyConditionKey)
);
export const OPERATORS: ReadonlySet<string> = new Set(
  Object.values(PolicyOperator)
);
export const LIMIT_METRICS: ReadonlySet<string> = new Set(
  Object.values(PolicyLimitMetric)
);
export const LIMIT_WINDOWS: ReadonlySet<string> = new Set(
  Object.values(PolicyLimitWindow)
);
export const LIMIT_SCOPES: ReadonlySet<string> = new Set(
  Object.values(PolicyLimitScope)
);
export const EFFECTS: ReadonlySet<string> = new Set(
  Object.values(PolicyEffect)
);
