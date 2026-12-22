import type { PolicyStatement } from "@/lib/policy/types";
import {
  checkCapabilities,
  checkConditions,
  checkLimits,
  checkUnlimitedValue,
} from "./checks";
import { CompatibilityCode, CompatibilitySeverity } from "./constants";
import {
  checkChainConsistency,
  checkResource,
  selectedEntries,
} from "./resource";
import type { CompatibilityFinding, ResolvedResource } from "./types";

/**
 * Compatibility findings for one statement.
 *
 * The severity split follows AWS: a statement that grants nothing at all is an
 * error, because the author cannot have meant it; a statement where only part
 * matches nothing is a warning, because the rest still applies. Findings never
 * block on their own, they are counted and rendered by the editor.
 */
export function checkStatement(
  statement: PolicyStatement,
  resources: readonly ResolvedResource[]
): CompatibilityFinding[] {
  const findings: CompatibilityFinding[] = [];

  for (const resource of resources) {
    findings.push(...checkResource(statement, resource));
  }
  findings.push(...checkChainConsistency(statement, resources));

  const entries = resources.flatMap((resource) => selectedEntries(resource));
  findings.push(...checkCapabilities(statement, entries));
  findings.push(...checkConditions(statement, entries));
  findings.push(...checkLimits(statement, entries));
  findings.push(...checkUnlimitedValue(statement, entries));

  const everyResourceEmpty =
    resources.length > 0 &&
    resources.every((resource) => resource.catalog !== null) &&
    entries.length === 0;

  if (everyResourceEmpty) {
    findings.push({
      code: CompatibilityCode.STATEMENT_MATCHES_NOTHING,
      severity: CompatibilitySeverity.ERROR,
      sid: statement.sid,
      field: "resource",
      message:
        "No resource in this statement selects a function that exists, so the statement has no effect.",
    });
  }

  return findings;
}
