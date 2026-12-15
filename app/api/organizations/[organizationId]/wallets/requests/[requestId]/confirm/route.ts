import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { STEP_UP_ACTIONS, sentEveryFactor } from "@/lib/mfa/step-up-policy";
import {
  authorizeAction,
  hasTwoFactor,
} from "@/lib/middleware/authorize-action";
import { readFields } from "@/lib/org/transfer-body";
import {
  WALLET_AUDIT_ACTION,
  WALLET_AUDIT_RESOURCE,
} from "@/lib/org-wallets/constants";
import { checkWalletCreationAllowed } from "@/lib/org-wallets/policy";
import {
  checkOpenRequest,
  completeWalletCreation,
  verifyWalletEmailCode,
  walletCreateDetails,
} from "@/lib/org-wallets/provisioning";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import {
  authenticatorMissing,
  emailDomainOf,
  requireOwnerSession,
  walletRefusal,
} from "../../../_lib/owner";

type Context = {
  params: Promise<{ organizationId: string; requestId: string }>;
};

/**
 * POST .../wallets/requests/:requestId/confirm: owner step-up (401 carries the
 * message to sign on wallet accounts), then the email code, then creation.
 */
export async function POST(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const { organizationId, requestId } = await context.params;
    const found = await requireOwnerSession(request, organizationId);
    if (!found.ok) {
      return found.response;
    }
    const { owner, session, ownerFactors } = found;
    if (!(await hasTwoFactor(owner.ownerUserId))) {
      return authenticatorMissing();
    }
    // Checked before the step-up, so a dead request or code spends no factor.
    const open = await checkOpenRequest(owner, requestId, true);
    if (!open.ok) {
      return walletRefusal(open);
    }
    const pending = open.request;
    // A downgrade or cap reached since the request is refused before any factor.
    const allowed = await checkWalletCreationAllowed(organizationId);
    if (!allowed.ok) {
      return walletRefusal(allowed);
    }

    const { fields, factors } = await readFields(request);
    const checkEmailCode = async (): Promise<NextResponse | null> => {
      const verified = await verifyWalletEmailCode(
        owner,
        requestId,
        fields.walletEmailCode
      );
      return verified.ok ? null : walletRefusal(verified);
    };
    // With every factor sent, a wrong email code is refused before any is spent.
    const checkCodeFirst = sentEveryFactor(ownerFactors, factors);
    const early = checkCodeFirst ? await checkEmailCode() : null;
    if (early) {
      return early;
    }
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.walletCreate,
      roleFloor: "owner",
      organizationId,
      body: { code: factors.code, signature: factors.signature },
      headers: request.headers,
      details: walletCreateDetails(owner, pending.label, pending.email),
    });
    if (!authorized.ok) {
      return authorized.response;
    }

    const late = checkCodeFirst ? null : await checkEmailCode();
    if (late) {
      return late;
    }

    const added = await completeWalletCreation(owner, requestId);
    if (!added.ok) {
      return walletRefusal(added);
    }
    const { wallet, subOrgId } = added;
    const emailDomain = emailDomainOf(pending.email);
    await recordAuditEvent({
      actor: {
        userId: owner.ownerUserId,
        organizationId,
        authMethod: "session",
      },
      action: WALLET_AUDIT_ACTION.ADDED,
      resourceType: WALLET_AUDIT_RESOURCE,
      resourceId: wallet.id,
      after: { label: wallet.label, address: wallet.address },
      metadata: {
        ...buildAuditMetadata(request),
        walletId: wallet.id,
        label: wallet.label,
        address: wallet.address,
        isPrimary: false,
        emailDomain,
        turnkeySubOrgId: subOrgId,
      },
      alertDetails: [
        `Organization: ${owner.organizationName}`,
        `Wallet: ${wallet.label} (${wallet.address})`,
        `Recovery email domain: ${emailDomain}`,
      ],
    });
    return NextResponse.json({ wallet: { ...wallet, email: pending.email } });
  } catch (error) {
    // Turnkey failures are handled in completeWalletCreation; this is the rest.
    logSystemError(
      ErrorCategory.DATABASE,
      "[OrgWallets] Failed to add a wallet",
      error,
      {
        endpoint:
          "/api/organizations/[organizationId]/wallets/requests/[requestId]/confirm",
        operation: "post",
      }
    );
    return NextResponse.json(
      {
        error:
          "The wallet could not be created. Try again with a new authenticator code; the emailed code works until it expires.",
      },
      { status: 500 }
    );
  }
}
