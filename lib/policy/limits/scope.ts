import { PolicyLimitScope } from "../constants";
import { principalId } from "../principal-facts";
import type { PolicyFacts, PolicyLimit, Principal } from "../types";
import { knownValue } from "./amount";

export function scopeKeyFor(
  limit: PolicyLimit,
  facts: PolicyFacts,
  principal?: Principal
): string {
  if (limit.scope === PolicyLimitScope.WORKFLOW) {
    return knownValue<string>(facts.workflowId) ?? "unknown-workflow";
  }
  if (limit.scope === PolicyLimitScope.PRINCIPAL) {
    // Without this the scope fell through to the organization bucket, so "each
    // person gets their own daily budget" was one budget everybody drew from
    // and the first spender could exhaust it for the rest.
    const id = principal ? principalId(principal) : null;
    return id ? `principal:${id}` : "unknown-principal";
  }
  return "organization";
}
