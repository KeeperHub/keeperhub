import "server-only";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { isFundingShortfall } from "@/lib/errors/funding-shortfall";
import { scrubSignedTransactions } from "@/lib/rpc/scrub-signed-transactions";

/**
 * The settled failure for a mined receipt with status 0. A receipt carries no
 * reason; using all the gas it was given points to out of gas.
 */
export function minedRevertError(
  receipt: { hash: string; blockNumber: number; gasUsed?: bigint },
  gasLimit?: bigint | null,
  fixedByUser = false
): OnChainRevertError {
  const outOfGas =
    gasLimit && receipt.gasUsed !== undefined && receipt.gasUsed >= gasLimit
      ? `; used all ${gasLimit} gas, likely out of gas${fixedByUser ? "; raise the Gas Limit" : ""}`
      : "";
  return new OnChainRevertError({
    message: `Transaction ${receipt.hash} reverted on-chain (execution reverted, status 0, block ${receipt.blockNumber})${outOfGas}`,
    transactionHash: receipt.hash,
    blockNumber: receipt.blockNumber,
  });
}

/**
 * Thrown when a directly-signed transaction was broadcast and then reverted
 * on-chain (receipt status 0).
 *
 * Mirrors SponsoredTxRevertError on the sponsored path: both mean "a real
 * transaction exists and it failed", as opposed to a pre-broadcast failure
 * where no hash exists at all. Keeping the hash on the error rather than only
 * inside the message is what lets the execution finalizer persist a structured
 * receipt for the failure instead of leaving the hash recoverable only by
 * parsing prose.
 *
 * The message is unchanged from the plain Error it replaces, so callers that
 * only read `error.message` (workflow steps, log lines) behave identically.
 */
export class OnChainRevertError extends Error {
  readonly kind = "onchain-revert" as const;
  readonly transactionHash: string;
  readonly blockNumber?: number;

  constructor(opts: {
    message: string;
    transactionHash: string;
    blockNumber?: number;
  }) {
    super(opts.message);
    this.name = "OnChainRevertError";
    this.transactionHash = opts.transactionHash;
    this.blockNumber = opts.blockNumber;
  }
}

export function isOnChainRevertError(
  error: unknown
): error is OnChainRevertError {
  return (
    error instanceof Error &&
    (error as OnChainRevertError).kind === "onchain-revert"
  );
}

/**
 * Recover the hash of a transaction that reached the chain and failed, from
 * whichever carrier the write path used. Returns undefined for pre-broadcast
 * failures, where there is nothing to reconcile.
 */
export function revertedTransactionHash(error: unknown): string | undefined {
  return isOnChainRevertError(error) ? error.transactionHash : undefined;
}

/**
 * Thrown when a directly-signed transaction was broadcast and then could not be
 * read back: `wait()` resolved without a receipt, or the Tempo receipt poll
 * lapsed before the chain answered.
 *
 * Mirrors SponsoredTxPendingError on the sponsored path. The distinction it
 * carries is the whole point: a transaction whose receipt we cannot read has
 * not failed. It is unknown, and it may still mine. Keeping the hash on the
 * error is what lets the finalizer settle the row as `unconfirmed` and hand it
 * to the reconciler, instead of stamping a terminal failure for a transaction
 * that exists on-chain and nowhere in our data.
 *
 * Callers MUST NOT retry on this error: the first send may still be landing,
 * and a retry would put a second transaction from the same wallet on-chain.
 *
 * The message is unchanged from the plain Error it replaces, so callers that
 * only read `error.message` behave identically.
 */
export class OnChainPendingError extends Error {
  readonly kind = "onchain-pending" as const;
  readonly transactionHash: string;
  // False only when no attempt can have sent it and no node knows the hash; `sendError` is that send's error.
  declare readonly mayHaveSent?: false;
  declare readonly sendError?: unknown;

  constructor(opts: {
    message: string;
    transactionHash: string;
    notSent?: { sendError: unknown };
  }) {
    // Callers quote the send error, which can carry the signed bytes.
    super(scrubSignedTransactions(opts.message));
    this.name = "OnChainPendingError";
    this.transactionHash = opts.transactionHash;
    if (opts.notSent) {
      this.mayHaveSent = false;
      this.sendError = opts.notSent.sendError;
    }
  }
}

export function isOnChainPendingError(
  error: unknown
): error is OnChainPendingError {
  return (
    error instanceof Error &&
    (error as OnChainPendingError).kind === "onchain-pending"
  );
}

/**
 * The fault domain a write step reports for a send whose outcome is unknown,
 * or undefined when the error is not one. An unknown outcome is the
 * platform's, unless a node answered that the wallet cannot pay: that stays
 * the author's, whatever another endpoint said about the same bytes.
 */
export function pendingSendErrorClass(
  error: unknown
): ExecutionErrorType | undefined {
  if (!isOnChainPendingError(error)) {
    return;
  }
  return isFundingShortfall(error.message)
    ? ExecutionErrorType.USER
    : ExecutionErrorType.SYSTEM;
}

/**
 * Recover the hash of a transaction that reached the chain, whatever its
 * outcome: reverted (conclusive) or unread (unknown). Returns undefined only
 * for pre-broadcast failures, where no transaction exists.
 *
 * Prefer this over `revertedTransactionHash` at the write-path boundary. The
 * two differ exactly where it matters: a reverted transaction is a settled
 * failure, an unread one is not settled at all, and both need their hash
 * persisted for the record to be complete.
 */
export function broadcastTransactionHash(error: unknown): string | undefined {
  if (isOnChainRevertError(error)) {
    return error.transactionHash;
  }
  return isOnChainPendingError(error) ? error.transactionHash : undefined;
}
