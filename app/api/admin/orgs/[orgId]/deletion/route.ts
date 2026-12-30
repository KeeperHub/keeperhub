import { NextResponse } from "next/server";
import { HttpStatus } from "@/lib/http-status";
import { authenticateKhAdmin } from "@/lib/kh-admin-auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { cancelDelete } from "@/lib/org/delete-cancel";
import { openDeleteRequest, setDeleteBlock } from "@/lib/org/delete-request";
import { readFields } from "@/lib/org/transfer-body";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";

const ACTIONS = new Set(["cancel", "block", "allow"]);
const ADMIN = {
  userId: null,
  authMethod: "kh-admin",
  actorLabel: "KeeperHub admin",
};

/**
 * POST /api/admin/orgs/:orgId/deletion
 *
 * Support, after checking who is asking. `action`:
 * - cancel: cancels the open delete request
 * - block: the same, and nobody can start another one
 * - allow: deletes can be started again
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ orgId: string }> }
): Promise<NextResponse> {
  const auth = authenticateKhAdmin(request);
  if (!auth.authenticated) {
    return NextResponse.json(
      { error: auth.error },
      { status: HttpStatus.UNAUTHORIZED }
    );
  }
  const { orgId } = await context.params;
  try {
    const { action } = (await readFields(request)).fields;
    if (typeof action !== "string" || !ACTIONS.has(action)) {
      return NextResponse.json(
        { error: 'action must be "cancel", "block" or "allow"' },
        { status: HttpStatus.BAD_REQUEST }
      );
    }
    const metadata = buildAuditMetadata(request);
    if (action !== "cancel") {
      // Blocked before the cancel, so no new request comes in between.
      if (!(await setDeleteBlock(orgId, action === "block"))) {
        return NextResponse.json(
          { error: "Organization not found" },
          { status: HttpStatus.NOT_FOUND }
        );
      }
      await recordAuditEvent({
        actor: { ...ADMIN, organizationId: orgId },
        action:
          action === "block"
            ? AUDIT_ACTIONS.orgDeleteBlocked
            : AUDIT_ACTIONS.orgDeleteAllowed,
        resourceType: AUDIT_RESOURCE_TYPES.organization,
        resourceId: orgId,
        metadata,
      });
    }
    const open = action === "allow" ? null : await openDeleteRequest(orgId);
    const cancelled =
      open !== null &&
      (await cancelDelete(open, ADMIN, "by KeeperHub support", metadata)) !==
        null;
    if (action === "cancel" && !cancelled) {
      return NextResponse.json(
        { error: "No delete request is open" },
        { status: HttpStatus.NOT_FOUND }
      );
    }
    return NextResponse.json({ orgId, action, cancelled });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Admin] Failed to change a delete request",
      error,
      { orgId }
    );
    return NextResponse.json(
      { error: "Internal server error" },
      { status: HttpStatus.INTERNAL_SERVER_ERROR }
    );
  }
}
