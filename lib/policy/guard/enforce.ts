import { ErrorCategory, logSystemWarn, logUserError } from "@/lib/logging";
import { PolicyDecisionReason } from "../constants";
import { evaluatePolicy } from "../engine";
import { failClosedDecision, shouldBlock } from "../evaluator";
import { getCompiledPolicySet } from "../store";
import { chargeLimits } from "./charge";
import { recordDecision, reportObservedBlock } from "./decision-log";
import { resolveGrantFact } from "./grants";
import type { GuardInput, GuardVerdict } from "./types";

/**
 * The server-side guardrail every enforcement point calls.
 *
 * One function, four checkpoints: load the policy set, resolve the grant,
 * evaluate, charge the budget, record the decision, return a verdict.
 *
 * The whole body is wrapped, so any unexpected throw becomes a denial. That is
 * the single most important property here: a bug in the policy engine must
 * never read as permission.
 */
export async function enforcePolicy(input: GuardInput): Promise<GuardVerdict> {
  try {
    const organizationId = input.organizationId;
    if (!organizationId) {
      return {
        blocked: true,
        decision: failClosedDecision(PolicyDecisionReason.NO_PRINCIPAL),
      };
    }

    const policySet = await getCompiledPolicySet(organizationId);
    if (policySet === null) {
      // Null is "could not read", never "no policies". Failing open here would
      // make a database blip a way to bypass every guardrail in the product.
      const decision = failClosedDecision(
        PolicyDecisionReason.STORE_UNAVAILABLE
      );
      await recordDecision(input, organizationId, decision);
      return { blocked: true, decision };
    }

    const grant = await resolveGrantFact(input, organizationId);
    if (!grant.ok) {
      const decision = failClosedDecision(PolicyDecisionReason.NOT_GRANTED);
      await recordDecision(input, organizationId, decision);
      logUserError(
        ErrorCategory.VALIDATION,
        "[Policy] Action refused: the subject holds no grant for this resource",
        undefined,
        { organizationId, capability: input.capability }
      );
      return { blocked: true, decision };
    }

    const decision = evaluatePolicy(
      {
        principal: input.principal,
        organizationId,
        capability: input.capability,
        facts: grant.facts,
        checkpoint: input.checkpoint,
        executionId: input.executionId,
        nodeId: input.nodeId,
        workflowId: input.workflowId,
      },
      policySet
    );

    // An allow only stands once its budget is taken. Deciding without charging
    // would let a policy declare a daily cap that nothing enforces.
    const charged = await chargeLimits({
      organizationId,
      decision,
      policySet,
      facts: grant.facts,
      principal: input.principal,
    });

    await recordDecision(input, organizationId, charged.decision);
    reportObservedBlock(input, organizationId, charged.decision);

    return {
      blocked: shouldBlock(charged.decision),
      decision: charged.decision,
      reservations: charged.reservations,
    };
  } catch (error) {
    // The line that stops an engine bug becoming an authorization bypass.
    logSystemWarn(
      ErrorCategory.WORKFLOW_ENGINE,
      "[Policy] The policy check threw; failing closed",
      error instanceof Error ? error : new Error(String(error)),
      { capability: input.capability }
    );
    return {
      blocked: true,
      decision: failClosedDecision(PolicyDecisionReason.ENGINE_ERROR),
    };
  }
}
