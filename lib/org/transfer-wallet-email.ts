import "server-only";

import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizationWallets, users } from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { deliverableAddress } from "@/lib/notifications/deliverable-address";
import {
  getTurnkeyRootUser,
  updateTurnkeyUserEmail,
} from "@/lib/turnkey/turnkey-client";

export type WalletEmailMove = {
  organizationId: string;
  subOrgId: string;
  userId: string;
  from: string;
  to: string;
};

/**
 * The Turnkey email changes an ownership transfer makes, one per wallet the
 * organization holds there. They match the wallet rows the transfer updates.
 * Reads only, and throws when Turnkey cannot be read so the transfer is
 * refused rather than left half done.
 */
export async function planWalletEmailMoves(params: {
  organizationId: string;
  newOwnerUserId: string;
}): Promise<WalletEmailMove[]> {
  const { organizationId, newOwnerUserId } = params;
  const [next] = await db
    .select({
      email: users.email,
      emailVerified: users.emailVerified,
      stepUpEmail: users.stepUpEmail,
      name: users.name,
    })
    .from(users)
    .where(eq(users.id, newOwnerUserId))
    .limit(1);
  const to = next ? deliverableAddress(next) : null;
  if (!to) {
    return [];
  }

  const wallets = await db
    .select({ subOrgId: organizationWallets.turnkeySubOrgId })
    .from(organizationWallets)
    .where(
      and(
        eq(organizationWallets.organizationId, organizationId),
        isNotNull(organizationWallets.turnkeySubOrgId)
      )
    );
  const subOrgIds = new Set(
    wallets
      .map((wallet) => wallet.subOrgId)
      .filter((id): id is string => Boolean(id))
  );

  const roots = await Promise.all(
    [...subOrgIds].map(async (subOrgId) => ({
      subOrgId,
      root: await getTurnkeyRootUser(subOrgId),
    }))
  );
  const moves: WalletEmailMove[] = [];
  for (const { subOrgId, root } of roots) {
    // Without a current email there is nothing to put back on failure.
    if (root.email && root.email.toLowerCase() !== to.toLowerCase()) {
      moves.push({
        organizationId,
        subOrgId,
        userId: root.userId,
        from: root.email,
        to,
      });
    }
  }
  return moves;
}

export async function applyWalletEmailMove(
  move: WalletEmailMove
): Promise<void> {
  await updateTurnkeyUserEmail(move.subOrgId, move.userId, move.to);
}

/** Put the previous email back after the transfer failed. */
export async function revertWalletEmailMove(
  move: WalletEmailMove
): Promise<void> {
  try {
    await updateTurnkeyUserEmail(move.subOrgId, move.userId, move.from);
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Transfer ownership] Wallet email rollback failed",
      error,
      { organization_id: move.organizationId }
    );
  }
}
