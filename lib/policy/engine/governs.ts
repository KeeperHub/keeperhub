import { arnStringMatches } from "../arn";
import { FactState } from "../constants";
import type { CompiledPolicy, PolicyRequest } from "../types";
import { factValue } from "./fact";

export function governs(
  policy: CompiledPolicy,
  request: PolicyRequest
): boolean {
  if (policy.managedCapabilities.includes(request.capability)) {
    return true;
  }
  const resource = factValue(request.facts.resource);
  if (resource.state !== FactState.KNOWN || !resource.value) {
    return false;
  }
  return policy.managedResourcePatterns.some((p) =>
    arnStringMatches(p, String(resource.value))
  );
}
