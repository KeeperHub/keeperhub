import { arnStringMatches } from "../arn";
import { FactProvenance, FactState, PolicyEffect } from "../constants";
import type { CompiledStatement, PolicyRequest } from "../types";
import { evaluateConditionMap } from "./condition";
import { factValue } from "./fact";
import { Match } from "./match";

/**
 * Whether a statement matches. The provenance rule lives here: a fact the
 * workflow itself produced can never make an allow match, so an attacker who
 * controls upstream data cannot talk the engine into permitting something.
 */
export function statementMatches(
  statement: CompiledStatement,
  request: PolicyRequest
): Match {
  if (!statement.capabilities.includes(request.capability)) {
    return Match.NO;
  }

  const isAllow = statement.effect === PolicyEffect.ALLOW;
  let result: Match = Match.YES;

  if (statement.resourcePatterns.length > 0) {
    const resource = factValue(request.facts.resource);
    if (resource.state !== FactState.KNOWN || !resource.value) {
      return Match.UNKNOWN;
    }
    if (isAllow && resource.provenance === FactProvenance.WORKFLOW_DERIVED) {
      // Unvouched. The grant layer is what promotes a resolved template to
      // authoritative; without that promotion it cannot ground a grant.
      return Match.UNKNOWN;
    }
    const hit = statement.resourcePatterns.some((p) =>
      arnStringMatches(p, String(resource.value))
    );
    if (!hit) {
      return Match.NO;
    }
  }

  const conditions = evaluateConditionMap(
    statement.condition,
    request,
    isAllow
  );
  if (conditions === Match.NO) {
    return Match.NO;
  }
  if (conditions === Match.UNKNOWN) {
    result = Match.UNKNOWN;
  }

  return result;
}
