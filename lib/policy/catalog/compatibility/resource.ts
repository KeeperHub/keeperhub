import {
  ARN_WILDCARD_DEEP,
  ARN_WILDCARD_SEGMENT,
  ArnSegment,
  parseArn,
} from "@/lib/policy";
import { PolicyEffect } from "@/lib/policy/constants";
import type { PolicyStatement } from "@/lib/policy/types";
import type { SelectorCatalogEntry } from "../types";
import { CompatibilityCode, CompatibilitySeverity } from "./constants";
import type { CompatibilityFinding, ResolvedResource } from "./types";

export function isWildcard(value: string): boolean {
  return value === ARN_WILDCARD_SEGMENT || value === ARN_WILDCARD_DEEP;
}

/** Reads chain, contract and selector out of a resource pattern. */
export function describeResource(pattern: string | undefined): {
  chainId: number | null;
  address: string | null;
  selector: string | null;
} {
  // A statement can legitimately name no resource: an offchain rule never does,
  // and an onchain rule being built has not chosen a contract yet.
  if (!pattern) {
    return { chainId: null, address: null, selector: null };
  }
  const result = parseArn(pattern);
  if (!result.ok) {
    return { chainId: null, address: null, selector: null };
  }

  let chainId: number | null = null;
  let address: string | null = null;
  let selector: string | null = null;

  for (const part of result.arn.parts) {
    if (part.type === ArnSegment.CHAIN && !isWildcard(part.id)) {
      const value = Number(part.id);
      chainId = Number.isInteger(value) ? value : null;
    }
    if (part.type === ArnSegment.CONTRACT && !isWildcard(part.id)) {
      address = part.id;
    }
    if (part.type === ArnSegment.FUNCTION && !isWildcard(part.id)) {
      selector = part.id;
    }
  }

  return { chainId, address, selector };
}

/** The catalog entries a resource pattern actually selects. */
export function selectedEntries(
  resource: ResolvedResource
): readonly SelectorCatalogEntry[] {
  if (!resource.catalog) {
    return [];
  }
  const writes = resource.catalog.entries.filter(
    (entry) =>
      entry.stateMutability !== "view" && entry.stateMutability !== "pure"
  );
  if (resource.selector === null) {
    return writes;
  }
  return writes.filter((entry) => entry.selector === resource.selector);
}

export function checkResource(
  statement: PolicyStatement,
  resource: ResolvedResource
): CompatibilityFinding[] {
  const findings: CompatibilityFinding[] = [];

  // Naming the implementation instead of the proxy is the quietest way to
  // write a rule that governs nothing: the transaction is sent to the proxy, so
  // an identifier pinned to the address behind it never matches.
  if (resource.address && resource.catalog?.proxiedBy) {
    findings.push({
      code: CompatibilityCode.IMPLEMENTATION_NOT_PROXY,
      severity: CompatibilitySeverity.ERROR,
      sid: statement.sid,
      field: "resource",
      subject: resource.pattern,
      message: `This is the implementation behind ${resource.catalog.proxiedBy}, not the address calls are sent to. Name the proxy instead, or this rule matches nothing.`,
    });
    return findings;
  }

  if (resource.address && resource.catalog?.entries.length === 0) {
    findings.push({
      code: CompatibilityCode.CONTRACT_UNVERIFIED,
      severity: CompatibilitySeverity.WARNING,
      sid: statement.sid,
      field: "resource",
      subject: resource.pattern,
      message:
        "Nothing describes this contract, so its functions cannot be listed. The rule still applies, but nothing can check that the selector exists.",
    });
    return findings;
  }

  const entries = selectedEntries(resource);

  if (resource.selector !== null && entries.length === 0 && resource.catalog) {
    findings.push({
      code: CompatibilityCode.SELECTOR_NOT_ON_CONTRACT,
      severity: CompatibilitySeverity.ERROR,
      sid: statement.sid,
      field: "resource",
      subject: resource.pattern,
      message: `No function with selector ${resource.selector} exists on this contract, so this resource matches nothing.`,
    });
    return findings;
  }

  if (entries.length === 0 && resource.catalog) {
    findings.push({
      code: CompatibilityCode.RESOURCE_MATCHES_NO_SELECTOR,
      severity: CompatibilitySeverity.WARNING,
      sid: statement.sid,
      field: "resource",
      subject: resource.pattern,
      message:
        "This contract exposes no state-changing functions, so the resource selects nothing a policy can govern.",
    });
  }

  for (const entry of entries) {
    if (resource.catalog?.collisions.includes(entry.selector)) {
      findings.push({
        code: CompatibilityCode.SELECTOR_COLLISION,
        severity: CompatibilitySeverity.SECURITY,
        sid: statement.sid,
        field: "resource",
        subject: entry.selector,
        message: `Selector ${entry.selector} is exposed by more than one function on this contract. A rule naming it covers all of them.`,
      });
    }
    if (entry.isDispatcher && statement.effect === PolicyEffect.ALLOW) {
      findings.push({
        code: CompatibilityCode.DISPATCHER_PERMITTED,
        severity: CompatibilitySeverity.SECURITY,
        sid: statement.sid,
        field: "resource",
        subject: entry.signature,
        message: `${entry.name} forwards arbitrary calls, so allowing it permits everything this contract can reach, not only the selector named here.`,
      });
    }
  }

  return findings;
}

export function checkChainConsistency(
  statement: PolicyStatement,
  resources: readonly ResolvedResource[]
): CompatibilityFinding[] {
  const chains = new Set(
    resources
      .map((resource) => resource.chainId)
      .filter((chainId): chainId is number => chainId !== null)
  );
  if (chains.size < 2) {
    return [];
  }
  return [
    {
      code: CompatibilityCode.CHAIN_MISMATCH,
      severity: CompatibilitySeverity.WARNING,
      sid: statement.sid,
      field: "resource",
      message: `This statement spans chains ${[...chains].sort((a, b) => a - b).join(", ")}. A condition that holds on one chain may bind nothing on another.`,
    },
  ];
}
