import { NextResponse } from "next/server";
import { toChecksumAddress } from "@/lib/address-utils";
import { apiError } from "@/lib/api-error";
import { auth } from "@/lib/auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { authorizeAction } from "@/lib/middleware/authorize-action";
import { getActiveOrgId } from "@/lib/middleware/org-context";
import { walletNamed } from "@/lib/org-wallets/detail-line";
import {
  findActiveWalletRow,
  findPrimaryWallet,
} from "@/lib/org-wallets/repository";
import { walletNotFoundResponse } from "@/lib/org-wallets/responses";
import { exportKeyVerifySchema } from "@/lib/schemas/wallet";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { exportTurnkeyPrivateKey } from "@/lib/turnkey/turnkey-client";
import { validateBody } from "@/lib/validate-request";
import { checkVerifyRateLimit } from "../_lib/rate-limit";

type ExportWallet = {
  userId: string | null;
  turnkeySubOrgId: string | null;
  walletAddress: string;
  solanaAddress: string | null;
};

type ExportReady<W> =
  | { ok: true; wallet: W; subOrgId: string; exportAddress: string }
  | { ok: false; response: NextResponse };

function refused(
  status: number,
  error: string
): { ok: false; response: NextResponse } {
  return { ok: false, response: NextResponse.json({ error }, { status }) };
}

/** Whether this caller may export this key, worked out before step-up. */
function exportReady<W extends ExportWallet>(
  wallet: W | null,
  walletId: string | undefined,
  userId: string,
  keyType: "evm" | "solana"
): ExportReady<W> {
  if (!wallet) {
    return walletId
      ? { ok: false, response: walletNotFoundResponse() }
      : refused(404, "No wallet found for this organization.");
  }
  if (wallet.userId !== userId) {
    return refused(403, "Only the wallet creator can export its private key");
  }
  if (!wallet.turnkeySubOrgId) {
    return refused(500, "Turnkey wallet configuration is incomplete");
  }
  if (keyType === "solana" && !wallet.solanaAddress) {
    return refused(400, "No Solana account is configured for this wallet");
  }
  const exportAddress =
    keyType === "solana"
      ? wallet.solanaAddress
      : toChecksumAddress(wallet.walletAddress);
  if (!exportAddress) {
    return refused(500, "Wallet address is not configured");
  }
  return { ok: true, wallet, subOrgId: wallet.turnkeySubOrgId, exportAddress };
}

/**
 * POST /api/user/wallet/export-key/verify
 *
 * Exports a Turnkey wallet's private key in plaintext. Authorization
 * stack (every check must pass):
 *
 *   1. authorizeAction — owner role floor, MFA enrolled, session step-up
 *                        cleared, and action step-up challenge (TOTP + email
 *                        for email/OAuth users; wallet signature for wallet
 *                        accounts).
 *   2. Wallet-creator check — wallet.userId === session.user.id. The TOTP
 *                              secret belongs to the user, but the wallet
 *                              might have been created by a different owner
 *                              of the same org.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const session = await auth.api.getSession({
      headers: request.headers,
    });

    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const activeOrgId = getActiveOrgId(session);
    if (!activeOrgId) {
      return NextResponse.json(
        { error: "No active organization" },
        { status: 400 }
      );
    }

    const rateLimit = checkVerifyRateLimit(session.user.id);
    if (!rateLimit.allowed) {
      return NextResponse.json(
        {
          error: "Too many verification attempts. Please wait before retrying.",
          retryAfter: rateLimit.retryAfter,
        },
        {
          status: 429,
          headers: { "Retry-After": String(rateLimit.retryAfter) },
        }
      );
    }

    const bodyValidation = await validateBody(request, exportKeyVerifySchema);
    if (!bodyValidation.success) {
      return bodyValidation.response;
    }
    const body = bodyValidation.data;

    const wallet = body.walletId
      ? await findActiveWalletRow(activeOrgId, body.walletId)
      : await findPrimaryWallet(activeOrgId);
    const keyType = body.keyType ?? "evm";
    const ready = exportReady(wallet, body.walletId, session.user.id, keyType);
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.walletExportKey,
      roleFloor: "owner",
      organizationId: activeOrgId,
      body,
      headers: request.headers,
      // A wallet account's signature names the wallet whose key leaves.
      details: wallet
        ? [`Wallet: ${walletNamed(wallet.label, wallet.walletAddress)}`]
        : undefined,
      // Known before any code or signature is used up.
      refusal: ready.ok ? undefined : ready.response,
    });
    if (!authorized.ok) {
      return authorized.response;
    }
    if (!ready.ok) {
      return ready.response;
    }
    const { subOrgId, exportAddress } = ready;
    const exported = ready.wallet;

    const privateKey = await exportTurnkeyPrivateKey(
      subOrgId,
      exportAddress,
      keyType
    );

    await recordAuditEvent({
      actor: {
        userId: session.user.id,
        organizationId: activeOrgId,
        authMethod: "session",
      },
      action: AUDIT_ACTIONS.walletPrivateKeyExported,
      resourceType: AUDIT_RESOURCE_TYPES.wallet,
      resourceId:
        keyType === "solana" ? exported.solanaAddress : exported.walletAddress,
      after: {
        keyType,
        walletId: exported.id,
        walletAddress: exportAddress,
      },
      metadata: buildAuditMetadata(request),
    });

    return NextResponse.json({
      privateKey,
      keyType,
      format: "hex",
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Wallet] Failed to verify and export private key",
      error,
      { endpoint: "/api/user/wallet/export-key/verify", operation: "post" }
    );
    return apiError(error, "Failed to export private key");
  }
}
