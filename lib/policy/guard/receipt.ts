import { FactState, PolicyOutcome } from "../constants";
import { EMPTY_CALLDATA, intentDigest } from "../intent-digest";
import type { PolicyDecision } from "../types";
import type { GuardInput } from "./types";

export function knownValue<T>(fact: {
  state: string;
  value?: unknown;
}): T | null {
  return fact.state === FactState.KNOWN ? ((fact.value as T) ?? null) : null;
}

/**
 * The digest an allow leaves behind for the signer to find.
 *
 * Only an allow issues one: a denial never reaches a signer, and an unmanaged
 * action needs no receipt because nothing governs it. A receipt is refused when
 * the target is not fully known, since a digest over unknowns would match the
 * wrong transaction.
 */
export function receiptFor(
  input: GuardInput,
  decision: PolicyDecision
): string | null {
  if (decision.outcome !== PolicyOutcome.ALLOW) {
    return null;
  }

  const chainId = knownValue<number>(input.facts.chainId);
  const to = knownValue<string>(input.facts.contractAddress);
  if (chainId === null || to === null) {
    return null;
  }

  return intentDigest({
    chainId,
    to,
    selector: knownValue<string>(input.facts.selector) ?? EMPTY_CALLDATA,
    valueWei: knownValue<string>(input.facts.nativeValueWei) ?? "0",
  });
}
