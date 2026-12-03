import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { closed, openLink } from "@/lib/org/transfer-link";
import { sendDeclinedNotice } from "@/lib/org/transfer-notices";
import { declineRequest } from "@/lib/org/transfer-request";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";

/**
 * POST /api/ownership-transfers/:token/decline
 *
 * The asked admin turns the request down. Nothing changes; the owner is
 * emailed.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ token: string }> }
): Promise<NextResponse> {
  try {
    const { token } = await context.params;
    const opened = await openLink(request, token);
    if (!opened.ok) {
      return opened.response;
    }
    const { session, request: found } = opened;
    if (!(await declineRequest(found.id))) {
      return closed();
    }
    await recordAuditEvent({
      actor: {
        userId: session.user.id,
        organizationId: found.organizationId,
        authMethod: "session",
      },
      action: "org.ownership_transfer_declined",
      resourceType: "member",
      resourceId: found.toMemberId,
      metadata: buildAuditMetadata(request),
    });
    sendDeclinedNotice({
      organizationId: found.organizationId,
      fromUserId: found.fromUserId,
      toUserId: session.user.id,
    }).catch(() => undefined);
    return NextResponse.json({ declined: true });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Transfer ownership] Decline failed",
      error,
      {
        endpoint: "/api/ownership-transfers/[token]/decline",
        operation: "decline",
      }
    );
    return NextResponse.json(
      { error: "Failed to decline the request" },
      { status: 500 }
    );
  }
}
