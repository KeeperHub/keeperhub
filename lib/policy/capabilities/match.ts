import { ARN_WILDCARD_DEEP, ARN_WILDCARD_SEGMENT } from "../arn";
import type { Capability } from "./constants";
import {
  CAPABILITY_SEPARATOR,
  CAPABILITY_WILDCARD_DEEP_SUFFIX,
  CAPABILITY_WILDCARD_SUFFIX,
} from "./constants";
import { ALL_CAPABILITIES, CAPABILITIES } from "./registry";
import { GuardDimension } from "./types";

/**
 * Ancestors of a capability, nearest first, derived from the dotted path.
 * `protocol.lending.borrow` yields `["protocol.lending", "protocol"]`.
 *
 * Ancestors are not themselves members of Capability: they are addressable in a
 * policy but never the identity of a concrete action.
 */
export function capabilityAncestors(id: Capability): readonly string[] {
  const parts = id.split(CAPABILITY_SEPARATOR);
  const out: string[] = [];
  for (let i = parts.length - 1; i > 0; i--) {
    out.push(parts.slice(0, i).join(CAPABILITY_SEPARATOR));
  }
  return out;
}

/**
 * Whether `pattern` covers `id`. A pattern is a capability, an ancestor path,
 * or either of those suffixed with a wildcard segment.
 *
 *   asset.transfer.**  covers asset.transfer.native
 *   asset.transfer.*   covers asset.transfer.native
 *   asset.transfer     covers asset.transfer.native
 *   asset.**           covers asset.transfer.native
 */
export function capabilityMatches(pattern: string, id: Capability): boolean {
  if (pattern === id) {
    return true;
  }
  if (pattern === ARN_WILDCARD_DEEP || pattern === ARN_WILDCARD_SEGMENT) {
    return true;
  }

  const deep = pattern.endsWith(CAPABILITY_WILDCARD_DEEP_SUFFIX);
  const shallow = pattern.endsWith(CAPABILITY_WILDCARD_SUFFIX);

  const trimmed = stripWildcardSuffix(pattern, deep, shallow);

  if (trimmed === id) {
    return true;
  }

  const prefix = `${trimmed}${CAPABILITY_SEPARATOR}`;
  if (!id.startsWith(prefix)) {
    return false;
  }

  // A single-segment wildcard matches exactly one level below the prefix; a
  // deep wildcard or a bare ancestor path matches any depth.
  if (shallow && !deep) {
    return !id.slice(prefix.length).includes(CAPABILITY_SEPARATOR);
  }

  return true;
}

function stripWildcardSuffix(
  pattern: string,
  deep: boolean,
  shallow: boolean
): string {
  if (deep) {
    return pattern.slice(0, -CAPABILITY_WILDCARD_DEEP_SUFFIX.length);
  }
  if (shallow) {
    return pattern.slice(0, -CAPABILITY_WILDCARD_SUFFIX.length);
  }
  return pattern;
}

/** Every capability a pattern covers. Used to expand a `manages` scope. */
export function expandCapabilityPattern(
  pattern: string
): readonly Capability[] {
  return ALL_CAPABILITIES.filter((id) => capabilityMatches(pattern, id));
}

/**
 * Whether a capability acts on a chain.
 *
 * Read from the guard dimensions rather than from a hand-kept list, so it
 * cannot drift: a capability that can be constrained by chain or contract is
 * onchain, and one that cannot is not. Querying a database and calling an
 * external endpoint sit in the data plane because they are things a workflow
 * does, but neither touches a chain, and presenting them as onchain would offer
 * a chain picker for a rule that can never bind one.
 */
export function isOnchainCapability(capability: Capability): boolean {
  const guards = CAPABILITIES[capability]?.guardDimensions ?? [];
  return (
    guards.includes(GuardDimension.CHAIN) ||
    guards.includes(GuardDimension.CONTRACT)
  );
}
