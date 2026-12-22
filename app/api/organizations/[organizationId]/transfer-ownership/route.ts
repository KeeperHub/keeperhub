import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { authorizeAction } from "@/lib/middleware/authorize-action";
import { policyRefusalFor } from "@/lib/middleware/policy-gate";
import { personLabel } from "@/lib/org/person-label";
import { asString, readFields } from "@/lib/org/transfer-body";
import { emailFailed, refusal, unauthorized } from "@/lib/org/transfer-errors";
import { memberAddress, sendRequestNotice } from "@/lib/org/transfer-notices";
import { precheckTransfer } from "@/lib/org/transfer-ownership";
import {
  cancelRequest,
  closeRequest,
  openRequest,
  saveRequest,
} from "@/lib/org/transfer-request";
import { OrgRoles } from "@/lib/organization/role-label";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { getOrgRole } from "@/lib/security/org-role";

type Context = { params: Promise<{ organizationId: string }> };

/**
 * POST /api/organizations/:organizationId/transfer-ownership
 *
 * The owner asks one of its admins to become the owner. Nothing changes yet:
 * the admin is emailed a link and accepts with their own step-up. Session
 * only, behind the owner's step-up (2FA code and email code, or a wallet
 * signature). A new request replaces an open one.
 */
export async function POST(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user?.id) {
      return unauthorized();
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

    const { fields, factors } = await readFields(request);
    const newOwnerMemberId = asString(fields.newOwnerMemberId)?.trim() ?? "";
    if (newOwnerMemberId === "") {
      return NextResponse.json(
        { error: "newOwnerMemberId is required." },
        { status: 400 }
      );
    }

    const params = {
      organizationId,
      ownerUserId: session.user.id,
      newOwnerMemberId,
    };
    // Refused before any code is emailed; checked again once saved.
    const early = await precheckTransfer(db, params);
    if (early) {
      return refusal(early);
    }
    // The link goes only by email, so an admin we cannot email cannot accept.
    if (!(await memberAddress(organizationId, newOwnerMemberId))) {
      return refusal("TARGET_UNREACHABLE");
    }

    // Owner, plus the second factors every sensitive action asks for. A first
    // call without codes gets 401 factors_required and an emailed code.
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.orgOwnershipTransfer,
      roleFloor: OrgRoles.OWNER,
      organizationId,
      body: factors,
      headers: request.headers,
    });
    if (!authorized.ok) {
      return authorized.response;
    }

    const userId = session.user.id;
    const saved = await saveRequest({
      organizationId,
      fromUserId: userId,
      toMemberId: newOwnerMemberId,
    });
    const { token, expiresAt } = saved;
    // Checked again with the request saved: a change meanwhile drops it, and
    // another tab may have replaced or cancelled it.
    const pending = await openRequest(organizationId);
    if (pending?.id !== saved.id) {
      return refusal(
        (await precheckTransfer(db, params)) ?? "REQUEST_REPLACED"
      );
    }
    const sent = await sendRequestNotice({
      organizationId,
      fromUserId: userId,
      toUserId: pending.toUserId,
      token,
      expiresAt,
    });
    if (!sent) {
      await closeRequest(saved.id);
      return emailFailed(
        "We could not send the email, so no request is open now. Try again in a minute."
      );
    }
    // Another tab may have replaced or cancelled it while the email went out.
    if ((await openRequest(organizationId))?.id !== saved.id) {
      return refusal("REQUEST_REPLACED");
    }
    await recordAuditEvent({
      actor: { userId, organizationId, authMethod: "session" },
      action: AUDIT_ACTIONS.orgOwnershipTransferRequested,
      resourceType: AUDIT_RESOURCE_TYPES.member,
      resourceId: newOwnerMemberId,
      after: {
        toMemberId: newOwnerMemberId,
        expiresAt: expiresAt.toISOString(),
      },
      metadata: buildAuditMetadata(request),
    });
    return NextResponse.json({
      status: "pending",
      newOwnerMemberId,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Transfer ownership] Request failed",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/transfer-ownership",
        operation: "request",
      }
    );
    return NextResponse.json(
      { error: "Failed to send the ownership request" },
      { status: 500 }
    );
  }
}

/**
 * GET /api/organizations/:organizationId/transfer-ownership
 *
 * The open request, for the owner: who was asked and until when.
 */
export async function GET(
  request: Request,
  context: Context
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
    const pending = await openRequest(organizationId);
    return NextResponse.json({
      pending: pending && {
        memberId: pending.toMemberId,
        name: personLabel({ name: pending.toName, email: pending.toEmail }),
        expiresAt: pending.expiresAt.toISOString(),
      },
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Transfer ownership] Status failed",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/transfer-ownership",
        operation: "status",
      }
    );
    return NextResponse.json(
      { error: "Failed to load the ownership request" },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/organizations/:organizationId/transfer-ownership
 *
 * The owner cancels the open request; its link stops working.
 */
export async function DELETE(
  request: Request,
  context: Context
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

    const cancelled = await cancelRequest(organizationId);
    if (cancelled) {
      await recordAuditEvent({
        actor: {
          userId: session.user.id,
          organizationId,
          authMethod: "session",
        },
        action: AUDIT_ACTIONS.orgOwnershipTransferCancelled,
        resourceType: AUDIT_RESOURCE_TYPES.organization,
        resourceId: organizationId,
        metadata: buildAuditMetadata(request),
      });
    }
    return NextResponse.json({ cancelled });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Transfer ownership] Cancel failed",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/transfer-ownership",
        operation: "cancel",
      }
    );
    return NextResponse.json(
      { error: "Failed to cancel the ownership request" },
      { status: 500 }
    );
  }
}
