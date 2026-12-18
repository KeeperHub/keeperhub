import { PolicyDecisionReason, PolicyOutcome } from "../constants";
import { POLICY_DENIAL_MESSAGE } from "../errors";
import { type ReservationHandle, reserveLimits } from "../limits";
import type {
  CompiledPolicySet,
  PolicyDecision,
  PolicyFacts,
  Principal,
} from "../types";

type ChargeInput = {
  organizationId: string;
  decision: PolicyDecision;
  policySet: CompiledPolicySet;
  facts: PolicyFacts;
  principal: Principal;
};

type ChargeOutcome = {
  decision: PolicyDecision;
  reservations: readonly ReservationHandle[];
};

/** The limits attached to the statements that permitted this action. */
function limitsOf(input: ChargeInput) {
  const matched = new Set(
    input.decision.matched.map((m) => `${m.policyId}|${m.sid}`)
  );

  return input.policySet.policies.flatMap((policy) =>
    policy.statements
      .filter((statement) => matched.has(`${policy.policyId}|${statement.sid}`))
      .flatMap((statement) =>
        statement.limits.map((limit) => ({
          policyId: policy.policyId,
          sid: statement.sid,
          limit,
        }))
      )
  );
}

/**
 * Take the budget the permitting statements require.
 *
 * Reserving before the action rather than counting after it is what makes
 * concurrent actions safe: two transfers racing for the last of a daily cap
 * each see the other's reservation, so they cannot both squeeze under it.
 *
 * A limit with no headroom turns the allow into a denial, which is the only
 * honest outcome: the statement permitted the action, and the budget did not.
 */
export async function chargeLimits(input: ChargeInput): Promise<ChargeOutcome> {
  if (input.decision.outcome !== PolicyOutcome.ALLOW) {
    return { decision: input.decision, reservations: [] };
  }

  const limits = limitsOf(input);
  if (limits.length === 0) {
    return { decision: input.decision, reservations: [] };
  }

  const outcome = await reserveLimits({
    organizationId: input.organizationId,
    limits,
    facts: input.facts,
    principal: input.principal,
  });

  if (outcome.ok) {
    return { decision: input.decision, reservations: outcome.reservations };
  }

  return {
    decision: {
      ...input.decision,
      outcome: PolicyOutcome.DENY,
      reason: PolicyDecisionReason.LIMIT_EXCEEDED,
      message: POLICY_DENIAL_MESSAGE[PolicyDecisionReason.LIMIT_EXCEEDED],
    },
    reservations: [],
  };
}
