import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { hasTwoFactor } from "@/lib/middleware/authorize-action";
import { readFields } from "@/lib/org/transfer-body";
import {
  WALLET_AUDIT_ACTION,
  WALLET_AUDIT_RESOURCE,
} from "@/lib/org-wallets/constants";
import { startWalletCreation } from "@/lib/org-wallets/provisioning";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import {
  authenticatorMissing,
  emailDomainOf,
  requireOwnerSession,
  walletRefusal,
} from "../_lib/owner";

type Context = { params: Promise<{ organizationId: string }> };

/**
 * POST /api/organizations/:organizationId/wallets/requests
 *
 * The owner starts adding a wallet: the label and email are checked and a
 * code is emailed to the new address. Owner, browser session only.
 */
export async function POST(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const found = await requireOwnerSession(request, organizationId);
    if (!found.ok) {
      return found.response;
    }
    if (!(await hasTwoFactor(found.owner.ownerUserId))) {
      return authenticatorMissing();
    }
    const { fields } = await readFields(request);
    const started = await startWalletCreation(
      found.owner,
      fields.label,
      fields.email
    );
    // Saved even when the code email failed, so it is audited either way.
    const { requestId } = started;
    if (requestId !== undefined) {
      await recordAuditEvent({
        actor: {
          userId: found.owner.ownerUserId,
          organizationId,
          authMethod: "session",
        },
        action: WALLET_AUDIT_ACTION.REQUESTED,
        resourceType: WALLET_AUDIT_RESOURCE,
        resourceId: requestId,
        metadata: {
          ...buildAuditMetadata(request),
          emailDomain: emailDomainOf(fields.email),
          codeSent: started.ok,
        },
      });
    }
    if (!started.ok) {
      // A saved request whose email failed still needs the factors to confirm.
      return walletRefusal(started, { ownerFactors: found.ownerFactors });
    }
    return NextResponse.json({
      requestId: started.requestId,
      codeExpiresAt: started.codeExpiresAt.toISOString(),
      resendsLeft: started.resendsLeft,
      ownerFactors: found.ownerFactors,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[OrgWallets] Failed to start a wallet request",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/wallets/requests",
        operation: "post",
      }
    );
    return NextResponse.json(
      { error: "Could not start adding the wallet. Try again in a minute." },
      { status: 500 }
    );
  }
}
