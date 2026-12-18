import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { policyRefusalFor } from "@/lib/middleware/policy-gate";
import { emailFailed, refusal, unauthorized } from "@/lib/org/transfer-errors";
import { sendRequestNotice } from "@/lib/org/transfer-notices";
import { renewToken } from "@/lib/org/transfer-request";
import { OrgRoles } from "@/lib/organization/role-label";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { getOrgRole } from "@/lib/security/org-role";

/**
 * POST /api/organizations/:organizationId/transfer-ownership/resend
 *
 * The owner emails the asked admin a new link; the old link stops working and
 * the expiry stays. At most one email a minute; a failed email keeps the old link.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ organizationId: string }> }
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user?.id) {
      return unauthorized();
    }
    if (
      (await getOrgRole(session.user.id, organizationId)) !== OrgRoles.OWNER
    ) {
      return refusal("NOT_OWNER");
    }

    // This route authenticates itself rather than through a gated resolver, so
    // it has to ask the gate on its own.
    const policyRefusal = await policyRefusalFor(request, {
      organizationId,
      userId: session.user.id,
    });
    if (policyRefusal) {
      return NextResponse.json(
        { error: policyRefusal.error, code: policyRefusal.code },
        { status: policyRefusal.status }
      );
    }

    const renewed = await renewToken(organizationId);
    if (renewed === null) {
      return NextResponse.json(
        { error: "There is no open ownership request.", code: "no_request" },
        { status: 404 }
      );
    }
    if (renewed === "too_soon") {
      return NextResponse.json(
        {
          error: "We just sent that email. Try again in a minute.",
          code: "too_soon",
        },
        { status: 429 }
      );
    }
    const { token, request: pending } = renewed;
    const sent = await sendRequestNotice({
      organizationId,
      fromUserId: pending.fromUserId,
      toUserId: pending.toUserId,
      token,
      expiresAt: pending.expiresAt,
    });
    if (!sent) {
      const restored = await renewed.undo().catch(() => false);
      return emailFailed(
        restored
          ? "We could not send the email, so the link sent before still works. Try again in a minute."
          : "We could not send the email, and the request changed meanwhile. Check the Users list."
      );
    }
    await recordAuditEvent({
      actor: {
        userId: session.user.id,
        organizationId,
        authMethod: "session",
      },
      action: AUDIT_ACTIONS.orgOwnershipTransferResent,
      resourceType: AUDIT_RESOURCE_TYPES.member,
      resourceId: pending.toMemberId,
      metadata: buildAuditMetadata(request),
    });
    return NextResponse.json({ sent: true });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Transfer ownership] Resend failed",
      error,
      {
        endpoint:
          "/api/organizations/[organizationId]/transfer-ownership/resend",
        operation: "resend",
      }
    );
    return NextResponse.json(
      { error: "Failed to resend the ownership request" },
      { status: 500 }
    );
  }
}
