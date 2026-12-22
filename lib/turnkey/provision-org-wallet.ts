import "server-only";
import { recordWalletInAddressBook } from "@/lib/address-book/record-wallet";
import { normalizeAddressForStorage } from "@/lib/address-utils";
import {
  buildWalletIntegrationPayload,
  createIntegration,
} from "@/lib/db/integrations";
import type { OrganizationWallet } from "@/lib/db/schema";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import {
  findPrimaryWallet,
  insertPrimaryWallet,
} from "@/lib/org-wallets/repository";
import { createTurnkeyWallet } from "@/lib/turnkey/turnkey-client";

/** A concurrent provision won the insert, but its wallet could not be read back. */
export class PrimaryWalletRaceError extends Error {
  constructor() {
    super("Another caller created the primary wallet");
    this.name = "PrimaryWalletRaceError";
  }
}

export type ProvisionWalletInput = {
  userId: string;
  organizationId: string;
  email: string;
};

export type ProvisionWalletResult = {
  // true when this call created the wallet; false when an active wallet
  // already existed (idempotent no-op, including the lost side of a race).
  created: boolean;
  walletAddress: string;
  solanaAddress: string | null; // NEW
  walletId: string | null;
  subOrgId: string | null;
};

function toResult(
  wallet: OrganizationWallet,
  created: boolean
): ProvisionWalletResult {
  return {
    created,
    walletAddress: wallet.walletAddress,
    solanaAddress: wallet.solanaAddress ?? null,
    walletId: wallet.turnkeyWalletId,
    subOrgId: wallet.turnkeySubOrgId,
  };
}

/**
 * Idempotently provision an organization's non-custodial Turnkey wallet.
 *
 * Returns the existing wallet untouched if the org already has a primary wallet
 * (so it is safe to call from multiple places - the signup hook, the session
 * backstop, and the manual POST /api/user/wallet route). A concurrent caller
 * that loses the insert race (any unique clash once a primary exists) is also
 * treated as a no-op rather than an error.
 *
 * Note: the Turnkey sub-org creation is not transactional with the DB insert,
 * so the race loser can leave an orphaned (unused) Turnkey sub-org. This
 * matches the pre-existing behaviour of the wallet route and is accepted.
 */
export async function provisionOrganizationWallet(
  input: ProvisionWalletInput
): Promise<ProvisionWalletResult> {
  const { userId, organizationId, email } = input;

  const existing = await findPrimaryWallet(organizationId);
  if (existing) {
    return toResult(existing, false);
  }

  const orgName = `org-${organizationId.slice(0, 8)}`;
  const turnkeyResult = await createTurnkeyWallet(email, orgName);
  const normalizedWalletAddress = normalizeAddressForStorage(
    turnkeyResult.walletAddress
  );

  const insert = await insertPrimaryWallet({
    createdByUserId: userId,
    organizationId,
    email,
    walletAddress: normalizedWalletAddress,
    solanaAddress: turnkeyResult.solanaAddress ?? null, // NEW — raw base58
    turnkeySubOrgId: turnkeyResult.subOrgId,
    turnkeyWalletId: turnkeyResult.walletId,
    turnkeyPrivateKeyId: turnkeyResult.privateKeyId,
  });
  if (!insert.inserted) {
    // A concurrent caller won the race. The Turnkey sub-org we just created
    // is orphaned; return the wallet that won.
    logSystemWarn(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Wallet] Provisioning race: another caller created the wallet first; orphaned Turnkey sub-org",
      undefined,
      {
        organizationId,
        orphanedSubOrgId: turnkeyResult.subOrgId,
        orphanedSolanaAddress: turnkeyResult.solanaAddress ?? "none",
      }
    );
    const winner = await findPrimaryWallet(organizationId);
    if (!winner) {
      throw new PrimaryWalletRaceError();
    }
    return toResult(winner, false);
  }

  await createIntegration(
    buildWalletIntegrationPayload(
      userId,
      organizationId,
      normalizedWalletAddress
    )
  );

  await recordWalletInAddressBook({
    organizationId,
    address: normalizedWalletAddress,
    label: "Org Wallet",
    createdBy: userId,
  });

  return {
    created: true,
    walletAddress: normalizedWalletAddress,
    solanaAddress: turnkeyResult.solanaAddress ?? null, // NEW
    walletId: turnkeyResult.walletId,
    subOrgId: turnkeyResult.subOrgId,
  };
}
