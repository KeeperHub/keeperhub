import "server-only";

import { and, eq, gt } from "drizzle-orm";
import type { ethers } from "ethers";
import { db } from "@/lib/db";
import { policyDecisions } from "@/lib/db/schema";
import { logSecurityEvent } from "@/lib/logging";
import { buildContractCallArn } from "@/lib/policy/arn";
import { Capability } from "@/lib/policy/capabilities";
import { resolveCallCapability } from "@/lib/policy/catalog/call-capability";
import {
  FactProvenance,
  FactState,
  PolicyCheckpoint,
  PolicyDecisionReason,
  PrincipalKind,
} from "@/lib/policy/constants";
import { PolicyDeniedError } from "@/lib/policy/errors";
import { failClosedDecision } from "@/lib/policy/evaluator";
import { enforcePolicy, recordDecision } from "@/lib/policy/guard";
import {
  EMPTY_CALLDATA,
  intentDigest,
  selectorOf,
} from "@/lib/policy/intent-digest";
import { unwrapForwardedCall } from "@/lib/policy/safe-unwrap";
import { programsInvoked } from "@/lib/policy/solana-programs";
import type { Fact, PolicyFacts } from "@/lib/policy/types";
import { withUsdValue } from "./price";
import { resolveTransactionSender, SenderRelation } from "./sender-resolution";
import { decodeSigningIntent } from "./signing-intent";

const UNKNOWN = { state: FactState.UNKNOWN } as const;

function known<T>(value: T): Fact<T> {
  return {
    state: FactState.KNOWN,
    value,
    provenance: FactProvenance.AUTHORITATIVE,
  };
}

type SolanaSigner = {
  signTransaction(unsignedBytes: Uint8Array): Promise<Uint8Array>;
};

export type SigningContext = {
  organizationId: string;
  chainId: number;
};

/**
 * Consume a receipt the node check left for this exact action.
 *
 * A match means policy already permitted this transaction, with the workflow
 * context this layer does not have: who triggered the run, and which rule
 * allowed it. Deciding again here without that context would refuse actions
 * that were legitimately allowed.
 *
 * The receipt is consumed, so it cannot authorise a second transaction.
 */
async function consumeReceipt(
  organizationId: string,
  digest: string
): Promise<boolean> {
  // A receipt that cannot be read is not a receipt. Letting the error escape
  // would turn an infrastructure problem into a crash inside the signer, where
  // the whole point is that every outcome is a decision. Falling through means
  // the call is judged in full, and that path refuses when the store is
  // unreachable, so nothing is permitted by an error here.
  let row: { id: string } | undefined;
  try {
    [row] = await db
      .select({ id: policyDecisions.id })
      .from(policyDecisions)
      .where(
        and(
          eq(policyDecisions.organizationId, organizationId),
          eq(policyDecisions.intentDigest, digest),
          eq(policyDecisions.receiptStatus, "pending"),
          gt(policyDecisions.receiptExpiresAt, new Date())
        )
      )
      .limit(1);
  } catch {
    return false;
  }

  if (!row) {
    return false;
  }

  await db
    .update(policyDecisions)
    .set({ receiptStatus: "consumed" })
    .where(eq(policyDecisions.id, row.id));
  return true;
}

function signingFacts(input: {
  chainId: number;
  to: string;
  selector: string;
  valueWei: string;
  capability: Capability;
}): PolicyFacts {
  return {
    capability: input.capability,
    resource: known(
      buildContractCallArn({
        chainId: input.chainId,
        contractAddress: input.to,
        selector: input.selector === EMPTY_CALLDATA ? null : input.selector,
      })
    ),
    chainId: known(input.chainId),
    contractAddress: known(input.to.toLowerCase()),
    selector:
      input.selector === EMPTY_CALLDATA ? UNKNOWN : known(input.selector),
    protocolSlug: UNKNOWN,
    // At signing there is no ABI, so the asset and counterparty a call names
    // cannot be decoded. They stay unknown, which makes a deny about them fire
    // and an allow about them not match.
    assets: UNKNOWN,
    counterparties: UNKNOWN,
    nativeValueWei: known(input.valueWei),
    usdValue: UNKNOWN,
    unbounded: UNKNOWN,
    gasPriceGwei: UNKNOWN,
    gasLimit: UNKNOWN,
    signerMode: UNKNOWN,
    triggerType: UNKNOWN,
    workflowId: UNKNOWN,
    workflowTags: UNKNOWN,
    projectId: UNKNOWN,
    sourceIp: UNKNOWN,
    httpHost: UNKNOWN,
    httpUrl: UNKNOWN,
    httpMethod: UNKNOWN,
    resourceId: UNKNOWN,
  };
}

/**
 * Check a transaction against policy at the moment it is signed.
 *
 * This is the layer that makes a rule universal. Not every path to a signature
 * goes through the workflow engine: direct execution APIs, agent calls and
 * single-node runs all reach a signer another way, and a check bound to the act
 * of signing catches every one of them, including paths that do not exist yet.
 *
 * It has only the chain, the address and the four-byte selector to work from,
 * which is exactly why identifiers are keyed on selector rather than on a
 * signature that cannot be recovered here.
 */
export async function assertSigningAllowed(
  context: SigningContext,
  tx: {
    to?: string | null;
    data?: string | null;
    value?: bigint | null;
    /** The spending account, when the payload names one. */
    from?: string | null;
  }
): Promise<void> {
  // Before anything about the target: whose money is this. A rule about what an
  // organization may do means nothing if the signature spends another
  // organization's wallet.
  await assertSenderBelongsToOrganization(context, tx.from);

  const to = tx.to;
  if (!to) {
    // A contract deployment has no target to name. Nothing in the identifier
    // grammar addresses it, so there is no rule it could match.
    return;
  }

  const selector = selectorOf(tx.data);
  const valueWei =
    tx.value === null || tx.value === undefined ? "0" : tx.value.toString();
  const digest = intentDigest({
    chainId: context.chainId,
    to,
    selector,
    valueWei,
  });

  if (await consumeReceipt(context.organizationId, digest)) {
    return;
  }

  // A Safe or a Roles modifier forwards the call, so the transaction names the
  // wrapper and not the address the money reaches. Checking only the outer call
  // would make routing through a Safe a way around every rule about a target.
  const forwarded = unwrapForwardedCall(tx.data);
  if (forwarded) {
    await decide(context, forwarded);
  }

  await decide(context, { to, selector, valueWei });
}

/** Check one call, whether it is the transaction itself or one it forwards. */
async function decide(
  context: SigningContext,
  call: { to: string; selector: string; valueWei: string }
): Promise<void> {
  const { to, selector, valueWei } = call;
  const baseCapability =
    selector === EMPTY_CALLDATA
      ? Capability.ASSET_TRANSFER_NATIVE
      : Capability.CONTRACT_WRITE;

  const base = signingFacts({
    chainId: context.chainId,
    to,
    selector,
    valueWei,
    capability: baseCapability,
  });

  // A dollar ceiling can only bind on something that has been priced. A plain
  // value transfer can be: its whole worth is the native amount, which is in
  // hand. A call with calldata cannot, because without an ABI there is no
  // telling what tokens it moves, and pricing only its native value would put a
  // token transfer under the ceiling at nothing. So that case keeps the fact
  // absent, which a limit refuses rather than measures.
  const facts =
    selector === EMPTY_CALLDATA
      ? await withUsdValue(base, context.chainId)
      : base;

  // What the function actually does, read from the contract rather than
  // assumed, so a rule about borrowing binds here too.
  const capability = await resolveCallCapability({
    chainId: context.chainId,
    facts,
    fallback: baseCapability,
  });

  const verdict = await enforcePolicy({
    principal: { kind: PrincipalKind.SERVICE, service: "signer" },
    organizationId: context.organizationId,
    capability,
    facts: { ...facts, capability },
    checkpoint: PolicyCheckpoint.SIGNING,
  });

  if (verdict.blocked) {
    throw new PolicyDeniedError({
      reason: verdict.decision.reason,
      sid: verdict.decision.matched[0]?.sid,
      policyId: verdict.decision.matched[0]?.policyId,
      policyVersion: verdict.decision.policyVersion,
    });
  }
}

/**
 * Wrap a signer so nothing it signs escapes policy.
 *
 * A proxy rather than a subclass, because the signer is built by an external
 * SDK and every caller holds it as an `ethers.Signer`. Guarding at the point
 * signers are created is what makes the check unavoidable: a route added
 * tomorrow gets it without knowing policy exists.
 */
/**
 * Both ways a transaction leaves this process.
 *
 * `sendTransaction` signs and broadcasts in one call. The path that broadcasts
 * through our own RPC failover does not use it: it populates, calls
 * `signTransaction`, and puts the raw hex on the wire itself. Guarding only the
 * first left the second unchecked, which is the path nearly every write
 * actually takes, so the backstop stood behind the exception rather than the
 * rule. The Solana guard below has always intercepted `signTransaction`, which
 * is the method its own callers use.
 *
 * A signature is the commitment. Checking at both is what makes the point of no
 * return the thing that is guarded, rather than whichever helper happened to be
 * reached.
 */
/**
 * Tell the organization that owns the account that somebody else asked to
 * spend from it.
 *
 * The refusal itself happens whatever this does. It is recorded against the
 * owner rather than the caller because the caller's log is not where anybody
 * looks for this: the organization whose funds were named is the one that needs
 * to see the attempt, and an empty policy set is no reason to leave it blind.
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
        principal: {
          kind: PrincipalKind.SERVICE,
          service: "signer",
        },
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
    // The refusal stands on its own. Losing the record must not turn a refusal
    // into anything else.
  }
}

/**
 * Refuse a signature that would spend from an account this organization does
 * not hold.
 *
 * The organization whose account it is governs that account, so it is resolved
 * from the decoded sender rather than taken from the request. Asking the acting
 * organization's policy about somebody else's account answers a question nobody
 * posed, and a permissive answer to it would be theft rather than permission:
 * nothing an organization writes about itself can authorise spending from an
 * account it does not own. There is no grammar for lending an account out, so
 * there is nothing a policy could say here that widens this, which is why the
 * refusal is unconditional and the owner's policy set is consulted for the
 * record rather than for the verdict.
 */
async function assertSenderBelongsToOrganization(
  context: SigningContext,
  from: string | null | undefined
): Promise<void> {
  const sender = await resolveTransactionSender(context.organizationId, from);

  if (
    sender.relation === SenderRelation.ABSENT ||
    sender.relation === SenderRelation.EXTERNAL ||
    sender.relation === SenderRelation.OWN
  ) {
    // Nothing of another organization's is at stake, so the rules below decide.
    return;
  }

  if (sender.relation === SenderRelation.FOREIGN) {
    await reportForeignSpend(
      context,
      sender.ownerOrganizationId,
      from as string
    );
  }

  // Two organizations recorded against one address cannot both be right, and
  // naming either of them guesses. Reading it as an address nobody holds would
  // be worse than guessing: it would let every organization spend from it.
  throw new PolicyDeniedError({
    reason: PolicyDecisionReason.CROSS_ORGANIZATION_SENDER,
  });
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
    // Nothing here can say what this signs. Treating an unreadable payload as
    // permitted is how an encoding becomes a way around every rule.
    throw new PolicyDeniedError({
      reason: PolicyDecisionReason.UNDECODABLE_PAYLOAD,
    });
  }
  await assertSigningAllowed(
    intent.chainId === null ? context : { ...context, chainId: intent.chainId },
    intent
  );
}

const GUARDED_SIGNING_METHODS = new Set(["sendTransaction", "signTransaction"]);

export function guardSigner(
  signer: ethers.Signer,
  context: SigningContext
): ethers.Signer {
  return new Proxy(signer, {
    get(target, property, receiver) {
      if (
        typeof property !== "string" ||
        !GUARDED_SIGNING_METHODS.has(property)
      ) {
        return Reflect.get(target, property, receiver);
      }
      return async (tx: {
        to?: string | null;
        data?: string | null;
        value?: bigint | null;
        from?: string | null;
      }) => {
        // `from` is carried through when the request names one, so a signature
        // that would spend another organization's wallet is refused here too
        // and not only on the payload path.
        await assertSigningAllowed(context, tx);
        return await (
          target as unknown as Record<
            string,
            (request: unknown) => Promise<unknown>
          >
        )[property](tx);
      };
    },
  });
}

/**
 * Check a Solana transaction against policy before it is signed.
 *
 * A Solana signer is handed serialized bytes rather than a target and calldata,
 * so the programs it invokes are read back out of the message. Every program in
 * the transaction is checked, because one instruction naming a denied program
 * is enough to refuse the whole thing: they are signed together and land
 * together.
 *
 * Bytes that will not decode are refused. A transaction nobody can describe is
 * not one that can be shown to comply.
 */
export async function assertSolanaSigningAllowed(
  context: SigningContext,
  bytes: Uint8Array
): Promise<void> {
  const programs = programsInvoked(bytes);
  if (programs.length === 0) {
    throw new PolicyDeniedError({
      reason: PolicyDecisionReason.FACT_UNRESOLVED,
    });
  }

  for (const program of programs) {
    await decide(context, {
      to: program,
      selector: EMPTY_CALLDATA,
      valueWei: "0",
    });
  }
}

/**
 * Wrap a Solana signer so nothing it signs escapes policy.
 *
 * The EVM and Solana paths share no code below the signer, so each one has to
 * be guarded where it is built. A rule that holds on one chain family and not
 * the other is not a rule.
 */
export function guardSolanaSigner<T extends SolanaSigner>(
  signer: T,
  context: SigningContext
): T {
  return new Proxy(signer, {
    get(target, property, receiver) {
      if (property !== "signTransaction") {
        return Reflect.get(target, property, receiver);
      }
      return async (bytes: Uint8Array) => {
        await assertSolanaSigningAllowed(context, bytes);
        return await target.signTransaction(bytes);
      };
    },
  });
}
