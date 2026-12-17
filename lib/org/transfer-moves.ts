import "server-only";

import {
  applyBillingEmailMove,
  planBillingEmailMove,
  revertBillingEmailMove,
} from "@/lib/org/transfer-billing";
import {
  applyWalletEmailMove,
  planWalletEmailMoves,
  revertWalletEmailMove,
} from "@/lib/org/transfer-wallet-email";

/** A change outside the database that an ownership transfer makes. */
export type TransferMove = {
  apply: () => Promise<void>;
  /** Never throws: a failed revert is logged for a person to fix. */
  revert: () => Promise<void>;
};

/**
 * Everything outside the database a transfer changes: the billing email and
 * the wallet's Turnkey email. Planned before the transaction, applied as its
 * last step, and reverted when it fails.
 */
export async function planTransferMoves(params: {
  organizationId: string;
  previousOwnerUserId: string;
  newOwnerUserId: string;
}): Promise<TransferMove[]> {
  const [billing, wallets] = await Promise.all([
    planBillingEmailMove(params),
    planWalletEmailMoves(params),
  ]);
  const moves: TransferMove[] = [];
  if (billing) {
    moves.push({
      apply: () => applyBillingEmailMove(billing),
      revert: () => revertBillingEmailMove(billing),
    });
  }
  for (const wallet of wallets) {
    moves.push({
      apply: () => applyWalletEmailMove(wallet),
      revert: () => revertWalletEmailMove(wallet),
    });
  }
  return moves;
}
