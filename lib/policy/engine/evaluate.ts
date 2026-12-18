import {
  PolicyDecisionReason,
  PolicyEffect,
  type PolicyEnforcementMode,
  PolicyOutcome,
} from "../constants";
import { makeDecision, resolveObservedOnly } from "../evaluator";
import type {
  CompiledPolicySet,
  MatchedStatement,
  PolicyDecision,
  PolicyRequest,
} from "../types";
import { governs } from "./governs";
import { matchCounts } from "./match";
import { statementMatches } from "./statement";

export function evaluatePolicy(
  request: PolicyRequest,
  policySet: CompiledPolicySet | null
): PolicyDecision {
  const startedAt = Date.now();

  const governing = (policySet?.policies ?? []).filter((p) =>
    governs(p, request)
  );

  if (governing.length === 0) {
    return makeDecision({
      outcome: PolicyOutcome.UNMANAGED,
      reason: PolicyDecisionReason.UNMANAGED,
      policyVersion: policySet?.version ?? null,
      startedAt,
    });
  }

  const governingPolicyIds = governing.map((p) => p.policyId);
  // An unknown policy is treated as enforcing: the fallback must not be the
  // value that stops a rule biting.
  const ENFORCING = "enforce" as PolicyEnforcementMode;
  const modeOf = new Map(
    governing.map((p) => [p.policyId, p.enforcement as PolicyEnforcementMode])
  );

  /**
   * Observational when nothing that produced the verdict is enforcing.
   *
   * Keyed on the statements that actually decided, so a policy that merely
   * claims the same scope has no say over whether another policy's rule bites.
   * With nothing matched the verdict is the default deny of the claimed scope,
   * and then it is the policies that claimed it that decide.
   */
  const observedFor = (ids: readonly string[]): boolean =>
    resolveObservedOnly(
      (ids.length > 0 ? ids : governingPolicyIds).map(
        (id) => modeOf.get(id) ?? ENFORCING
      )
    );

  const observedOnly = observedFor(governingPolicyIds);
  const base = {
    governingPolicyIds,
    observedOnly,
    policyVersion: policySet?.version ?? null,
    startedAt,
  };

  const matched: Record<PolicyEffect, MatchedStatement[]> = {
    [PolicyEffect.ALLOW]: [],
    [PolicyEffect.DENY]: [],
  };

  for (const policy of governing) {
    for (const statement of policy.statements) {
      if (matchCounts(statementMatches(statement, request), statement.effect)) {
        matched[statement.effect].push({
          policyId: policy.policyId,
          sid: statement.sid,
          effect: statement.effect,
        });
      }
    }
  }

  // Deny overrides everything. It is the only effect that is monotonic under
  // adding a policy, which is why a real ceiling has to be written as one.
  if (matched[PolicyEffect.DENY].length > 0) {
    return makeDecision({
      ...base,
      outcome: PolicyOutcome.DENY,
      reason: PolicyDecisionReason.EXPLICIT_DENY,
      matched: matched[PolicyEffect.DENY],
      observedOnly: observedFor(
        matched[PolicyEffect.DENY].map((m) => m.policyId)
      ),
    });
  }

  if (matched[PolicyEffect.ALLOW].length > 0) {
    return makeDecision({
      ...base,
      outcome: PolicyOutcome.ALLOW,
      reason: PolicyDecisionReason.EXPLICIT_ALLOW,
      matched: matched[PolicyEffect.ALLOW],
      observedOnly: observedFor(
        matched[PolicyEffect.ALLOW].map((m) => m.policyId)
      ),
    });
  }

  // Managed, and nothing permitted it. This is the allowlist behaviour, and the
  // most common cause of a workflow that stops without an obvious reason.
  return makeDecision({
    ...base,
    outcome: PolicyOutcome.DENY,
    reason: PolicyDecisionReason.NO_MATCHING_ALLOW,
  });
}
