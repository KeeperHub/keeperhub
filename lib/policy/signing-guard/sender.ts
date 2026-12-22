import { logSecurityEvent } from "@/lib/logging";
import { Capability } from "@/lib/policy/capabilities";
import {
  PolicyCheckpoint,
  PolicyDecisionReason,
  PrincipalKind,
} from "@/lib/policy/constants";
import { PolicyDeniedError } from "@/lib/policy/errors";
import { failClosedDecision } from "@/lib/policy/evaluator";
import { recordDecision } from "@/lib/policy/guard";
import { EMPTY_CALLDATA } from "@/lib/policy/intent-digest";
import {
  resolveTransactionSender,
  SenderRelation,
} from "@/lib/policy/sender-resolution";
import { signingFacts } from "./facts";
import type { SigningContext } from "./types";

/**
 * Tell the organization that owns the account that somebody else asked to spend
 * from it.
 *
 * Recorded against the owner rather than the caller: the caller's log is not
 * where anybody looks for this, and an empty policy set is no reason to leave
 * the owner blind.
 */
async function reportForeignSpend(
  context: SigningContext,
  ownerOrganizationId: string,
  from: string
): Promise<void> {
  logSecurityEvent(
    "policy.cross_organization_sender",
    {
      actingOrganizationId: context.organizationId,
      ownerOrganizationId,
      chainId: context.chainId,
    },
    { level: "warning", tags: { organizationId: ownerOrganizationId } }
  );

  try {
    await recordDecision(
      {
        principal: { kind: PrincipalKind.SERVICE, service: "signer" },
        organizationId: ownerOrganizationId,
        capability: Capability.CONTRACT_WRITE,
        facts: signingFacts({
          chainId: context.chainId,
          to: from,
          selector: EMPTY_CALLDATA,
          valueWei: "0",
          capability: Capability.CONTRACT_WRITE,
        }),
        checkpoint: PolicyCheckpoint.SIGNING,
      },
      ownerOrganizationId,
      failClosedDecision(PolicyDecisionReason.CROSS_ORGANIZATION_SENDER)
    );
  } catch {
    // Losing the record must not turn a refusal into anything else.
  }
}

/**
 * Refuse a signature that would spend from an account this organization does
 * not hold.
 *
 * The organization whose account it is governs that account, so it is resolved
 * from the decoded sender rather than taken from the request. Nothing an
 * organization writes about itself can authorise spending from an account it
 * does not own, and there is no grammar for lending an account out, so the
 * refusal is unconditional and the owner is told rather than asked.
 */
export async function assertSenderBelongsToOrganization(
  context: SigningContext,
  from: string | null | undefined
): Promise<void> {
  const sender = await resolveTransactionSender(context.organizationId, from);

  if (
    sender.relation === SenderRelation.ABSENT ||
    sender.relation === SenderRelation.EXTERNAL ||
    sender.relation === SenderRelation.OWN
  ) {
    return;
  }

  if (sender.relation === SenderRelation.FOREIGN) {
    await reportForeignSpend(
      context,
      sender.ownerOrganizationId,
      from as string
    );
  }

  // Ambiguous ownership falls through to the same refusal. Two organizations
  // recorded against one address cannot both be right, and reading it as an
  // address nobody holds would let either of them spend from it.
  throw new PolicyDeniedError({
    reason: PolicyDecisionReason.CROSS_ORGANIZATION_SENDER,
  });
}
