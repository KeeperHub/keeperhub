import { PolicyDecisionReason } from "@/lib/policy/constants";
import { PolicyDeniedError } from "@/lib/policy/errors";
import { intentDigest, selectorOf } from "@/lib/policy/intent-digest";
import { unwrapForwardedCall } from "@/lib/policy/safe-unwrap";
import { decodeSigningIntent } from "@/lib/policy/signing-intent";
import { decide } from "./decide";
import { consumeReceipt } from "./receipt";
import { assertSenderBelongsToOrganization } from "./sender";
import type { SignableTransaction, SigningContext } from "./types";

/**
 * Check a transaction against policy at the moment it is signed.
 *
 * This is the layer that makes a rule universal. Direct execution APIs, agent
 * calls and single-node runs all reach a signer without passing the workflow
 * engine, and a check bound to the act of signing catches every one of them,
 * including paths that do not exist yet.
 */
export async function assertSigningAllowed(
  context: SigningContext,
  tx: SignableTransaction
): Promise<void> {
  // Whose money, before anything about the target.
  await assertSenderBelongsToOrganization(context, tx.from);

  const to = tx.to;
  if (!to) {
    // A contract deployment names no target, so no rule addresses it.
    return;
  }

  const selector = selectorOf(tx.data);
  const valueWei = tx.value?.toString() ?? "0";
  const digest = intentDigest({
    chainId: context.chainId,
    to,
    selector,
    valueWei,
  });

  if (await consumeReceipt(context.organizationId, digest)) {
    return;
  }

  // A Safe or Roles modifier forwards the call, so the transaction names the
  // wrapper and not the address the money reaches. Checking only the outer call
  // would make routing through a Safe a way around every rule about a target.
  const forwarded = unwrapForwardedCall(tx.data);
  if (forwarded) {
    await decide(context, forwarded);
  }

  await decide(context, { to, selector, valueWei });
}

/**
 * The signing check for a payload whose fields are not already in hand.
 *
 * A broadcast of something signed earlier, a blob handed over for signature, a
 * typed-data authorization: each is a request to move value, and each arrives
 * encoded. Decoding first is what makes the rules apply to the transaction
 * rather than to the shape the caller chose to send it in.
 */
export async function assertSigningAllowedForPayload(
  context: SigningContext,
  payload: unknown
): Promise<void> {
  const intent = decodeSigningIntent(payload);
  if (intent === null) {
    // Treating an unreadable payload as permitted is how an encoding becomes a
    // way around every rule.
    throw new PolicyDeniedError({
      reason: PolicyDecisionReason.UNDECODABLE_PAYLOAD,
    });
  }

  await assertSigningAllowed(
    intent.chainId === null ? context : { ...context, chainId: intent.chainId },
    intent
  );
}
