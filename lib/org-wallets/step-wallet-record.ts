import type { StepSigningWallet } from "@/lib/db/schema";
import { WALLET_SOURCE } from "./constants";
import type { SigningWallet } from "./types";

// Keyed by the step's context object: the step logger and the signer share it.
const records = new WeakMap<object, StepSigningWallet>();
// A narrowed copy of a step's context, mapped back to the step's own.
const owners = new WeakMap<object, object>();

/** Lets a copy of a step's context record for that step. */
export function linkStepContext(copy: object, original: object): void {
  owners.set(copy, owners.get(original) ?? original);
}

/** Notes the wallet a step signs with; the latest choice wins. Safe and manual sends sign with the primary. */
export function noteStepWallet(
  context: object | undefined,
  wallet: Pick<SigningWallet, "id" | "address" | "source">
): void {
  if (!context) {
    return;
  }
  records.set(owners.get(context) ?? context, {
    walletId: wallet.id,
    address: wallet.address,
    source:
      wallet.source === WALLET_SOURCE.FALLBACK ||
      wallet.source === WALLET_SOURCE.WORKFLOW
        ? wallet.source
        : WALLET_SOURCE.PRIMARY,
  });
}

/** The wallet a step noted, cleared so a retry starts empty. */
export function takeStepWallet(
  context: object | undefined
): StepSigningWallet | null {
  if (!context) {
    return null;
  }
  const noted = records.get(context) ?? null;
  records.delete(context);
  return noted;
}
