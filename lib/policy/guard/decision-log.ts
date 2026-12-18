import { db } from "@/lib/db";
import { policyDecisions } from "@/lib/db/schema";
import { ErrorCategory, logSystemWarn, logWarn } from "@/lib/logging";
import { FactState, POLICY_RECEIPT_TTL_MS, PolicyOutcome } from "../constants";
import type { PolicyDecision, Principal } from "../types";
import { summariseFactsForLog } from "./fact-log";
import { receiptFor } from "./receipt";
import type { GuardInput } from "./types";

function principalIdOf(principal: Principal): string | undefined {
  switch (principal.kind) {
    case "member":
    case "oauth":
      return principal.userId;
    case "api_key":
      return principal.apiKeyId;
    case "service":
      return principal.service;
    case "platform":
      return principal.operator;
    default:
      return undefined;
  }
}

/**
 * Announce a refusal that monitor mode let through.
 *
 * Monitor mode exists to show what a policy would do before it can hurt
 * anything, and a signal nobody is told about does not do that. A warning
 * rather than an error: the organization asked for it not to block yet, and
 * raising it as a system error would page somebody every time a customer tries
 * a rule out.
 */
export function reportObservedBlock(
  input: GuardInput,
  organizationId: string,
  decision: PolicyDecision
): void {
  if (!decision.observedOnly) {
    return;
  }
  if (
    decision.outcome === PolicyOutcome.ALLOW ||
    decision.outcome === PolicyOutcome.UNMANAGED
  ) {
    return;
  }

  logWarn("[Policy] A policy in monitor mode would have blocked this action", {
    organizationId,
    capability: input.capability,
    outcome: decision.outcome,
    reason: decision.reason,
    // Safe to name here: this reaches the operator's own logs, not the person
    // who ran the workflow.
    matched: decision.matched.map((m) => m.sid).join(",") || "none",
    workflowId: input.workflowId ?? "",
    nodeId: input.nodeId ?? "",
  });
}

/**
 * Write one decision to the log.
 *
 * Exported so a refusal the engine never evaluated can still be recorded
 * against the organization it concerns: a request to spend another
 * organization's account is refused before any policy set is read, and that
 * organization is the one that needs to see it.
 */
export async function recordDecision(
  input: GuardInput,
  organizationId: string,
  decision: PolicyDecision
): Promise<void> {
  // Unmanaged decisions are the overwhelming majority and carry no
  // information: an organization with no policy would otherwise write a row per
  // node per run forever.
  if (decision.outcome === PolicyOutcome.UNMANAGED) {
    return;
  }

  // A receipt lets the signing check recognise an action this decision already
  // permitted rather than deciding it again without the context this layer had.
  const receipt = receiptFor(input, decision);

  try {
    await db.insert(policyDecisions).values({
      organizationId,
      checkpoint: input.checkpoint,
      capability: input.capability,
      resource:
        input.facts.resource.state === FactState.KNOWN
          ? String(input.facts.resource.value)
          : null,
      outcome: decision.outcome,
      reason: decision.reason,
      matchedSids: decision.matched.map((m) => m.sid),
      governingPolicyIds: decision.governingPolicyIds,
      facts: summariseFactsForLog(input.facts),
      intentDigest: receipt,
      receiptStatus: receipt ? "pending" : null,
      receiptExpiresAt: receipt
        ? new Date(Date.now() + POLICY_RECEIPT_TTL_MS)
        : null,
      observedOnly: decision.observedOnly,
      policyVersion: decision.policyVersion,
      principalKind: input.principal.kind,
      principalId: principalIdOf(input.principal),
      executionId: input.executionId,
      nodeId: input.nodeId,
      workflowId: input.workflowId,
      durationMs: decision.durationMs,
    });
  } catch (error) {
    // Losing a log row must never turn an allow into a deny or the reverse.
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[Policy] Failed to record a policy decision",
      error instanceof Error ? error : new Error(String(error)),
      { organizationId }
    );
  }
}
