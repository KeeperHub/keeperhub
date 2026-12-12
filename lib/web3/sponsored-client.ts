import "server-only";
import type { Address } from "viem";
import { findPrimaryWallet } from "@/lib/org-wallets/repository";
import type { SigningWallet } from "@/lib/org-wallets/types";
import { isSponsorshipSupported } from "@/lib/web3/turnkey-sponsorship-config";

/**
 * Sponsorship preflight: resolves the run's wallet (the primary when none) and
 * returns the Turnkey identifiers needed by the sponsored transaction
 * manager.
 *
 * Returns null when sponsorship cannot be set up so callers fall back
 * to direct signing. Reasons for null:
 *   - chain is not in the Turnkey Gas Station allowlist
 *   - the org has no primary wallet
 *   - the wallet row is missing its Turnkey sub-organization id
 *
 * This file intentionally does NOT call Turnkey itself -- it only assembles
 * the parameters the manager will pass to ethSendTransaction. Keeping the
 * preflight DB read separate from the API call lets the manager stay
 * agnostic of how the wallet was provisioned.
 */
export type SponsoredClientResult = {
  subOrgId: string;
  walletAddress: Address;
  chainId: number;
};

export async function createSponsoredClient(
  organizationId: string,
  chainId: number,
  runWallet?: SigningWallet
): Promise<SponsoredClientResult | null> {
  if (!isSponsorshipSupported(chainId)) {
    return null;
  }

  const wallet = runWallet
    ? {
        turnkeySubOrgId: runWallet.turnkeySubOrgId,
        walletAddress: runWallet.address,
      }
    : await findPrimaryWallet(organizationId);
  if (!wallet) {
    return null;
  }

  if (wallet.turnkeySubOrgId === null) {
    return null;
  }

  return {
    subOrgId: wallet.turnkeySubOrgId,
    walletAddress: wallet.walletAddress as Address,
    chainId,
  };
}
