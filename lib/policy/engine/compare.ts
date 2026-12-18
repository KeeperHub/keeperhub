import { arnStringMatches } from "../arn";
import { PolicyOperator } from "../constants";
import type { PolicyConditionOperand } from "../types";
import { Match } from "./match";
import { comparableValues } from "./operands";

export function compareNumeric(
  op: PolicyOperator,
  left: string,
  right: PolicyConditionOperand
): Match {
  const a = Number(left);
  const b = Number(right);
  if (Number.isNaN(a) || Number.isNaN(b)) {
    return Match.UNKNOWN;
  }
  switch (op) {
    case PolicyOperator.LT:
      return a < b ? Match.YES : Match.NO;
    case PolicyOperator.LTE:
      return a <= b ? Match.YES : Match.NO;
    case PolicyOperator.GT:
      return a > b ? Match.YES : Match.NO;
    case PolicyOperator.GTE:
      return a >= b ? Match.YES : Match.NO;
    default:
      return Match.UNKNOWN;
  }
}

export function compareEquality(
  op: PolicyOperator,
  left: unknown,
  right: PolicyConditionOperand
): Match {
  const equal = comparableValues(left).some(
    (value) => String(value) === String(right)
  );
  if (op === PolicyOperator.EQ) {
    return equal ? Match.YES : Match.NO;
  }
  return equal ? Match.NO : Match.YES;
}

const NEGATED_NETWORK_OPERATORS: readonly PolicyOperator[] = [
  PolicyOperator.NOT_IN_CIDR,
  PolicyOperator.NOT_IN_DOMAIN,
];

/**
 * Membership of a network set, by CIDR range or by domain pattern.
 *
 * A value the matcher cannot read never matches, so a malformed rule refuses
 * rather than letting something through. The list must be a list: a single
 * string would silently compare against nothing.
 */
export function compareNetwork(
  op: PolicyOperator,
  left: unknown,
  right: PolicyConditionOperand,
  matches: (value: string, patterns: readonly string[]) => boolean
): Match {
  if (!Array.isArray(right)) {
    return Match.UNKNOWN;
  }
  const hit = matches(String(left), right);
  const negated = NEGATED_NETWORK_OPERATORS.includes(op);
  return hit === negated ? Match.NO : Match.YES;
}

export function compareMembership(
  op: PolicyOperator,
  left: unknown,
  right: PolicyConditionOperand
): Match {
  if (!Array.isArray(right)) {
    return Match.UNKNOWN;
  }
  const values = comparableValues(left).map((entry) => String(entry));
  // Membership accepts an identifier pattern as well as a literal, so an `in`
  // list holding a wildcard protocol identifier matches the same way a resource
  // pattern does.
  //
  // Deliberately described rather than shown: Tailwind scans source files for
  // class candidates, and a bracketed token whose value contains a slash then
  // two asterisks is read as an arbitrary property. It emits that as a CSS
  // declaration, which opens a comment and silently swallows the rest of the
  // stylesheet, theme tokens included.
  const present = values.some((value) =>
    right.some(
      (candidate) => candidate === value || arnStringMatches(candidate, value)
    )
  );
  if (op === PolicyOperator.IN) {
    return present ? Match.YES : Match.NO;
  }
  return present ? Match.NO : Match.YES;
}
