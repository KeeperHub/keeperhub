import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { readFields } from "@/lib/org/transfer-body";
import {
  WALLET_AUDIT_ACTION,
  WALLET_AUDIT_RESOURCE,
} from "@/lib/org-wallets/constants";
import { renameWallet } from "@/lib/org-wallets/provisioning";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { requireOwnerSession, walletRefusal } from "../_lib/owner";

type Context = {
  params: Promise<{ organizationId: string; walletId: string }>;
};

/**
 * PATCH /api/organizations/:organizationId/wallets/:walletId
 *
 * Renames a wallet: body { label }. Owner, browser session only.
 */
export async function PATCH(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const { organizationId, walletId } = await context.params;
    const found = await requireOwnerSession(request, organizationId);
    if (!found.ok) {
      return found.response;
    }
    const { fields } = await readFields(request);
    const renamed = await renameWallet(organizationId, walletId, fields.label);
    if (!renamed.ok) {
      return walletRefusal(renamed);
    }
    const { previous, label } = renamed;
    if (previous !== label) {
      await recordAuditEvent({
        actor: {
          userId: found.owner.ownerUserId,
          organizationId,
          authMethod: "session",
        },
        action: WALLET_AUDIT_ACTION.RENAMED,
        resourceType: WALLET_AUDIT_RESOURCE,
        resourceId: walletId,
        before: { label: previous },
        after: { label },
        metadata: buildAuditMetadata(request),
      });
    }
    return NextResponse.json({ id: walletId, label });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[OrgWallets] Failed to rename a wallet",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/wallets/[walletId]",
        operation: "patch",
      }
    );
    return NextResponse.json(
      { error: "Could not rename the wallet. Try again in a minute." },
      { status: 500 }
    );
  }
}
