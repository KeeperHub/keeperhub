/**
 * Release a held Tempo payment now (claim, broadcast, wait for the receipt).
 *
 * The single "release and wait" path shared by the manual workflow action
 * (broadcast-held-payment step) and the session endpoint. The scheduled poller
 * uses its own fire-and-reconcile path in broadcast-due.ts instead.
 *
 * Every release funnels through the guarded `claimHeldPayment`, so a payment
 * can never be broadcast twice: the loser of the claim gets `not-pending`.
 */
import "server-only";

import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { orgHaltRefusal } from "@/lib/execute/org-halt-gate";
import { onHeldPaymentRoute } from "@/lib/tempo/held-payment-route";
import {
  claimHeldPayment,
  getHeldPaymentForOrg,
  markBroadcast,
  markConfirmed,
  markFailed,
} from "@/lib/tempo/held-payments";
import { getErrorMessage } from "@/lib/utils";
import { isOnChainPendingError } from "@/lib/web3/onchain-revert";
import { broadcastStoredTempoTx } from "@/plugins/tempo/steps/tempo-tx-core";

export type ReleaseHeldPaymentResult =
  | {
      ok: true;
      paymentId: string;
      transactionHash: string;
      from: string;
      to: string;
      chainId: number;
    }
  | {
      ok: false;
      reason:
        | "not-found"
        | "expired"
        | "not-pending"
        | "halted"
        | "halt-unknown"
        | "broadcast-failed"
        | "broadcast-pending";
      error: string;
      /** Current row status, for surfacing to the caller. */
      status?: string;
      transactionHash?: string;
    };

async function haltedRelease(
  organizationId: string,
  status: string
): Promise<ReleaseHeldPaymentResult | undefined> {
  const halted = await orgHaltRefusal(organizationId, "held-payment-release");
  return (
    halted && {
      ok: false,
      reason:
        halted.errorClass === ExecutionErrorType.USER
          ? "halted"
          : "halt-unknown",
      error: halted.error,
      status,
    }
  );
}

export async function releaseHeldPaymentNow(params: {
  paymentId: string;
  organizationId: string;
}): Promise<ReleaseHeldPaymentResult> {
  const { paymentId, organizationId } = params;

  const existing = await getHeldPaymentForOrg(paymentId, organizationId);
  if (!existing) {
    return {
      ok: false,
      reason: "not-found",
      error: `Held payment ${paymentId} was not found for this organization.`,
    };
  }
  if (existing.validBefore <= Math.floor(Date.now() / 1000)) {
    return {
      ok: false,
      reason: "expired",
      error:
        "This held payment's validity window has closed; it can no longer be broadcast.",
      status: existing.status,
    };
  }

  // The claim refuses a halted organization too; this names the reason.
  const halted = await haltedRelease(organizationId, existing.status);
  if (halted) {
    return halted;
  }

  const claimed = await claimHeldPayment(paymentId, organizationId);
  if (!claimed) {
    // Halted between the check and the claim: the payment is still pending.
    const late = await haltedRelease(organizationId, existing.status);
    if (late) {
      return late;
    }
    return {
      ok: false,
      reason: "not-pending",
      error:
        "Payment is not in pending state (already released, cancelled, or currently broadcasting).",
      status: existing.status,
    };
  }

  try {
    const { hash } = await onHeldPaymentRoute(
      organizationId,
      claimed.rpcSelection,
      (rpcScope) =>
        broadcastStoredTempoTx({
          chainId: claimed.chainId,
          rpcScope,
          serialized: claimed.serializedTx,
          expectedHash: claimed.precomputedHash,
          waitForConfirmation: true,
        })
    );
    await markConfirmed(claimed.id, hash);
    return {
      ok: true,
      paymentId: claimed.id,
      transactionHash: hash,
      from: claimed.fromAddress,
      to: claimed.toAddress,
      chainId: claimed.chainId,
    };
  } catch (error) {
    if (isOnChainPendingError(error)) {
      await markBroadcast(claimed.id, error.transactionHash);
      return {
        ok: false,
        reason: "broadcast-pending",
        error: error.message,
        status: "broadcast",
        transactionHash: error.transactionHash,
      };
    }
    const message = getErrorMessage(error);
    await markFailed(claimed.id, message);
    return {
      ok: false,
      reason: "broadcast-failed",
      error: message,
      status: "failed",
    };
  }
}
