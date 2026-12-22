import { PolicyDecisionReason } from "@/lib/policy/constants";
import { PolicyDeniedError } from "@/lib/policy/errors";
import { EMPTY_CALLDATA } from "@/lib/policy/intent-digest";
import { programsInvoked } from "@/lib/policy/solana-programs";
import { decide } from "./decide";
import type { SigningContext } from "./types";

/**
 * Check a Solana transaction against policy before it is signed.
 *
 * A Solana signer is handed serialized bytes rather than a target and calldata,
 * so the programs it invokes are read back out of the message. Every program is
 * checked, because one instruction naming a denied program is enough to refuse
 * the whole thing: they are signed together and land together. Bytes that will
 * not decode are refused, since a transaction nobody can describe cannot be
 * shown to comply.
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
