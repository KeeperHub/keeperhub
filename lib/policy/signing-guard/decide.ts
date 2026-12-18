import { Capability } from "@/lib/policy/capabilities";
import { resolveCallCapability } from "@/lib/policy/catalog/call-capability";
import { PolicyCheckpoint, PrincipalKind } from "@/lib/policy/constants";
import { PolicyDeniedError } from "@/lib/policy/errors";
import { enforcePolicy } from "@/lib/policy/guard";
import { EMPTY_CALLDATA } from "@/lib/policy/intent-digest";
import { withUsdValue } from "@/lib/policy/price";
import { signingFacts } from "./facts";
import type { SignableCall, SigningContext } from "./types";

/** Judge one call, and throw if policy refuses it. */
export async function decide(
  context: SigningContext,
  call: SignableCall
): Promise<void> {
  const { to, selector, valueWei } = call;
  const movesNativeValueOnly = selector === EMPTY_CALLDATA;
  const baseCapability = movesNativeValueOnly
    ? Capability.ASSET_TRANSFER_NATIVE
    : Capability.CONTRACT_WRITE;

  const base = signingFacts({
    chainId: context.chainId,
    to,
    selector,
    valueWei,
    capability: baseCapability,
  });

  // A dollar ceiling binds only on something priced. A plain value transfer can
  // be priced, since its whole worth is the native amount. A call with calldata
  // cannot: without an ABI there is no telling what tokens it moves, and
  // pricing only the native part would read a token transfer as worth nothing,
  // so the fact stays absent and a limit refuses rather than measures.
  const facts = movesNativeValueOnly
    ? await withUsdValue(base, context.chainId)
    : base;

  // What the function does, read from the contract rather than assumed, so a
  // rule about borrowing binds here too.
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
