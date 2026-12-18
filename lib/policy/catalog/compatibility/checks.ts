import type { PolicyConditionKey } from "@/lib/policy/constants";
import { PolicyEffect } from "@/lib/policy/constants";
import type { PolicyStatement } from "@/lib/policy/types";
import {
  AMBIENT_CONDITION_KEYS,
  LIMIT_BEARING_RISK_CLASSES,
} from "../constants";
import type { SelectorCatalogEntry } from "../types";
import { CompatibilityCode, CompatibilitySeverity } from "./constants";
import type { CompatibilityFinding } from "./types";

export function bindableKeys(
  entries: readonly SelectorCatalogEntry[]
): Set<PolicyConditionKey> {
  const keys = new Set<PolicyConditionKey>(AMBIENT_CONDITION_KEYS);
  for (const entry of entries) {
    for (const key of entry.conditionKeys) {
      keys.add(key);
    }
  }
  return keys;
}

export function checkConditions(
  statement: PolicyStatement,
  entries: readonly SelectorCatalogEntry[]
): CompatibilityFinding[] {
  if (!statement.condition || entries.length === 0) {
    return [];
  }
  const bindable = bindableKeys(entries);
  const findings: CompatibilityFinding[] = [];

  for (const key of Object.keys(statement.condition)) {
    if (key.startsWith("signal.") || bindable.has(key as PolicyConditionKey)) {
      continue;
    }
    findings.push({
      code: CompatibilityCode.CONDITION_BINDS_NOTHING,
      severity: CompatibilitySeverity.WARNING,
      sid: statement.sid,
      field: "condition",
      subject: key,
      message: `None of the selected functions expose "${key}", so this condition can never be read for them.`,
    });
  }
  return findings;
}

export function checkLimits(
  statement: PolicyStatement,
  entries: readonly SelectorCatalogEntry[]
): CompatibilityFinding[] {
  if (!statement.limit?.length || entries.length === 0) {
    return [];
  }
  const anyLimitBearing = entries.some(
    (entry) =>
      entry.supportsLimits &&
      LIMIT_BEARING_RISK_CLASSES.includes(entry.riskClass)
  );
  if (anyLimitBearing) {
    return [];
  }
  return [
    {
      code: CompatibilityCode.LIMIT_BINDS_NOTHING,
      severity: CompatibilitySeverity.WARNING,
      sid: statement.sid,
      field: "limit",
      message:
        "None of the selected functions move a measurable amount, so this limit never charges anything.",
    },
  ];
}

/**
 * A statement whose verb does not match the functions it names.
 *
 * The capability is a gate: a statement whose capability list does not include
 * the one a request carries never matches, whatever its resource says. So a
 * rule can name exactly the right contract and the right function and still do
 * nothing, with nothing about it looking wrong.
 *
 * Which way that fails depends on the effect, and neither is good. A permission
 * that never matches refuses work the author meant to allow. A prohibition that
 * never matches is inert, and is only covered at all because a claimed scope
 * refuses by default.
 */
export function checkCapabilities(
  statement: PolicyStatement,
  entries: readonly SelectorCatalogEntry[]
): CompatibilityFinding[] {
  if (entries.length === 0 || statement.capability.length === 0) {
    return [];
  }

  const named = new Set(statement.capability);
  const unreachable = entries.filter((entry) => !named.has(entry.capability));
  if (unreachable.length === 0 || unreachable.length < entries.length) {
    // A partial mismatch is covered by the per-function report below; this is
    // for the case where the statement can match none of them.
    return unreachable.length === 0
      ? []
      : [
          {
            code: CompatibilityCode.CAPABILITY_MISMATCH,
            severity: CompatibilitySeverity.WARNING,
            sid: statement.sid,
            field: "capability",
            subject: unreachable[0]?.signature,
            message: `${unreachable.length} of the selected functions are not covered by this rule's action, so it does not apply to them. Add ${unreachable[0]?.capability} to cover them.`,
          },
        ];
  }

  return [
    {
      code: CompatibilityCode.CAPABILITY_MISMATCH,
      severity: CompatibilitySeverity.ERROR,
      sid: statement.sid,
      field: "capability",
      subject: entries[0]?.signature,
      message: `This rule's action does not cover any function it names, so it never applies. The functions selected are ${[...new Set(entries.map((e) => e.capability))].join(", ")}.`,
    },
  ];
}

/**
 * An allow over functions that move value, with nothing capping how much.
 *
 * Legal and enforceable, so not an error, but it is the difference between "may
 * supply to Aave" and "may supply the entire treasury to Aave", which is worth
 * saying out loud before it is saved.
 */
export function checkUnlimitedValue(
  statement: PolicyStatement,
  entries: readonly SelectorCatalogEntry[]
): CompatibilityFinding[] {
  if (statement.effect !== PolicyEffect.ALLOW || statement.limit?.length) {
    return [];
  }
  const valueMoving = entries.filter((entry) => entry.supportsLimits);
  if (valueMoving.length === 0) {
    return [];
  }
  return [
    {
      code: CompatibilityCode.UNLIMITED_VALUE_ALLOW,
      severity: CompatibilitySeverity.SECURITY,
      sid: statement.sid,
      field: "limit",
      message: `This allows ${valueMoving.length} function${valueMoving.length === 1 ? "" : "s"} that move value, with no limit on how much.`,
    },
  ];
}
