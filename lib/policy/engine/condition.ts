import { FactProvenance, FactState, isSignalConditionKey } from "../constants";
import type {
  PolicyCondition,
  PolicyConditionMap,
  PolicyRequest,
  PolicySignalBundle,
} from "../types";
import { CONDITION_GROUP } from "../types";
import { factValue, readFact } from "./fact";
import { Match } from "./match";
import { evaluatePredicate } from "./predicate";

function evaluateSignal(
  signals: PolicySignalBundle | undefined,
  key: string,
  predicate: PolicyCondition
): Match {
  const signal = signals?.[key as keyof PolicySignalBundle];
  if (!signal?.available) {
    // An unavailable signal is unknown, never false. A missing risk score must
    // not read as "not risky".
    return Match.UNKNOWN;
  }
  return evaluatePredicate(predicate, signal.value);
}

/**
 * One condition, three-valued.
 *
 * A fact that is not known is undetermined rather than false, and the caller
 * decides what that means: an allow needs a definite yes, a deny treats
 * undetermined as a hit.
 */
function evaluateOne(
  key: string,
  predicate: PolicyCondition,
  request: PolicyRequest,
  isAllow: boolean
): Match {
  if (isSignalConditionKey(key)) {
    return evaluateSignal(request.signals, key, predicate);
  }
  const fact = factValue(readFact(request.facts, key, request.principal));
  if (fact.state !== FactState.KNOWN) {
    return Match.UNKNOWN;
  }
  if (isAllow && fact.provenance === FactProvenance.WORKFLOW_DERIVED) {
    return Match.UNKNOWN;
  }
  return evaluatePredicate(predicate, fact.value);
}

function evaluateAllOf(
  branches: readonly PolicyConditionMap[],
  request: PolicyRequest,
  isAllow: boolean
): Match {
  let result: Match = Match.YES;
  for (const branch of branches) {
    const one = evaluateConditionMap(branch, request, isAllow);
    if (one === Match.NO) {
      return Match.NO;
    }
    if (one === Match.UNKNOWN) {
      result = Match.UNKNOWN;
    }
  }
  return result;
}

function evaluateAnyOf(
  branches: readonly PolicyConditionMap[],
  request: PolicyRequest,
  isAllow: boolean
): Match {
  // An empty group names no alternative, so nothing satisfies it.
  let result: Match = Match.NO;
  for (const branch of branches) {
    const one = evaluateConditionMap(branch, request, isAllow);
    if (one === Match.YES) {
      return Match.YES;
    }
    if (one === Match.UNKNOWN) {
      result = Match.UNKNOWN;
    }
  }
  return result;
}

/**
 * A condition map, with its groups.
 *
 * Plain keys are combined with AND, which is what most rules want. `anyOf` is
 * an either-or, and it is the reason this is recursive: a branch is itself a
 * condition map, so a group can hold a group.
 *
 * The three-valued combination is the part worth stating. An AND is NO if any
 * branch is NO, and undetermined if any is undetermined. An OR is YES if any
 * branch is YES, and only undetermined when nothing said yes and something
 * could not be told. Read the other way round, an OR whose branches are all NO
 * is NO, which is what stops a group quietly widening an allow.
 */
export function evaluateConditionMap(
  condition: PolicyConditionMap,
  request: PolicyRequest,
  isAllow: boolean
): Match {
  let result: Match = Match.YES;

  for (const [key, value] of Object.entries(condition)) {
    if (!value) {
      continue;
    }

    let one: Match;
    if (key === CONDITION_GROUP.ANY_OF) {
      one = evaluateAnyOf(
        value as readonly PolicyConditionMap[],
        request,
        isAllow
      );
    } else if (key === CONDITION_GROUP.ALL_OF) {
      one = evaluateAllOf(
        value as readonly PolicyConditionMap[],
        request,
        isAllow
      );
    } else {
      one = evaluateOne(key, value as PolicyCondition, request, isAllow);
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
