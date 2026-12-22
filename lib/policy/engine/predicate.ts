import { PolicyOperator } from "../constants";
import { hostMatchesAnyDomain, ipInAnyCidr } from "../network-match";
import type { PolicyCondition, PolicyConditionOperand } from "../types";
import {
  compareEquality,
  compareMembership,
  compareNetwork,
  compareNumeric,
} from "./compare";
import { Match } from "./match";
import { comparableValues } from "./operands";

export function evaluatePredicate(
  predicate: PolicyCondition,
  raw: unknown
): Match {
  let result: Match = Match.YES;
  const entries = Object.entries(predicate) as [
    PolicyOperator,
    PolicyConditionOperand,
  ][];
  for (const [op, operand] of entries) {
    let one: Match;
    switch (op) {
      case PolicyOperator.LT:
      case PolicyOperator.LTE:
      case PolicyOperator.GT:
      case PolicyOperator.GTE:
        one = comparableValues(raw).some(
          (value) => compareNumeric(op, String(value), operand) === Match.YES
        )
          ? Match.YES
          : Match.NO;
        break;
      case PolicyOperator.EQ:
      case PolicyOperator.NEQ:
        one = compareEquality(op, raw, operand);
        break;
      case PolicyOperator.IN:
      case PolicyOperator.NOT_IN:
        one = compareMembership(op, raw, operand);
        break;
      case PolicyOperator.IN_CIDR:
      case PolicyOperator.NOT_IN_CIDR:
        one = compareNetwork(op, raw, operand, ipInAnyCidr);
        break;
      case PolicyOperator.IN_DOMAIN:
      case PolicyOperator.NOT_IN_DOMAIN:
        one = compareNetwork(op, raw, operand, hostMatchesAnyDomain);
        break;
      case PolicyOperator.MATCHES:
        one =
          typeof operand === "string" &&
          comparableValues(raw).some((value) =>
            new RegExp(operand).test(String(value))
          )
            ? Match.YES
            : Match.NO;
        break;
      default:
        one = Match.UNKNOWN;
    }
    if (one === Match.NO) {
      return Match.NO;
    }
    if (one === Match.UNKNOWN) {
      result = Match.UNKNOWN;
    }
  }
  return result;
}
