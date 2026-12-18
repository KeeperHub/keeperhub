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

export const TRANSFER_MOVE_KINDS = {
  billingEmail: "billing_email",
  walletEmail: "wallet_email",
} as const;

export type TransferMoveKind =
  (typeof TRANSFER_MOVE_KINDS)[keyof typeof TRANSFER_MOVE_KINDS];

/** A change outside the database that an ownership transfer makes. */
export type TransferMove = {
  kind: TransferMoveKind;
  from: string;
  to: string;
  apply: () => Promise<void>;
  /** Never throws: a failed revert is logged for a person to fix. */
  revert: () => Promise<void>;
};

/** A provider the transfer depends on could not be read or written. */
export class TransferMoveError extends Error {
  constructor(cause: unknown) {
    super("A provider call for the ownership transfer failed", { cause });
    this.name = "TransferMoveError";
  }
}

async function asMoveError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new TransferMoveError(error);
  }
}

/**
 * Everything outside the database a transfer changes: the billing email and
 * the wallet's Turnkey email. Planned before the transaction, applied as its
 * last step, and reverted when it fails.
 */
export function planTransferMoves(params: {
  organizationId: string;
  previousOwnerUserId: string;
  newOwnerUserId: string;
}): Promise<TransferMove[]> {
  return asMoveError(async () => {
    const [billing, wallets] = await Promise.all([
      planBillingEmailMove(params),
      planWalletEmailMoves(params),
    ]);
    const moves: TransferMove[] = [];
    if (billing) {
      moves.push({
        kind: TRANSFER_MOVE_KINDS.billingEmail,
        from: billing.from,
        to: billing.to,
        apply: () => asMoveError(() => applyBillingEmailMove(billing)),
        revert: () => revertBillingEmailMove(billing),
      });
    }
    for (const wallet of wallets) {
      moves.push({
        kind: TRANSFER_MOVE_KINDS.walletEmail,
        from: wallet.from,
        to: wallet.to,
        apply: () => asMoveError(() => applyWalletEmailMove(wallet)),
        revert: () => revertWalletEmailMove(wallet),
      });
    }
    return moves;
  });
}
