import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { authorizeAction } from "@/lib/middleware/authorize-action";
import { personLabel } from "@/lib/org/person-label";
import { sendRequestNotice } from "@/lib/org/transfer-notices";
import {
  precheckTransfer,
  type TransferOwnershipError,
} from "@/lib/org/transfer-ownership";
import {
  cancelRequest,
  openRequest,
  saveRequest,
} from "@/lib/org/transfer-request";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { getOrgRole } from "@/lib/security/org-role";

// Every refusal leaves the roles as they were.
const ERRORS: Record<
  TransferOwnershipError,
  { message: string; status: number; code: string }
> = {
  NOT_MEMBER: {
    message: "You are not a member of this organization.",
    status: 403,
    code: "not_member",
  },
  NOT_OWNER: {
    message: "Only the organization owner can transfer ownership.",
    status: 403,
    code: "not_owner",
  },
  TARGET_IS_SELF: {
    message: "You are already the Owner of this organization.",
    status: 400,
    code: "target_is_self",
  },
  TARGET_NOT_FOUND: {
    message:
      "That member is no longer in this organization, so nothing changed. You are still the Owner.",
    status: 404,
    code: "target_not_found",
  },
  TARGET_NOT_ADMIN: {
    message:
      "That member is no longer an Admin, so nothing changed. Only an Admin can become the Owner.",
    status: 409,
    code: "target_not_admin",
  },
  TARGET_DEACTIVATED: {
    message:
      "That member's account is deactivated, so nothing changed. A deactivated account cannot own the organization.",
    status: 409,
    code: "target_deactivated",
  },
};

function refusal(error: TransferOwnershipError): NextResponse {
  const { message, status, code } = ERRORS[error];
  return NextResponse.json({ error: message, code }, { status });
}

type TransferBody = {
  newOwnerMemberId: string;
  code?: string;
  emailOtp?: string;
  signature?: string;
};

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

async function readBody(request: Request): Promise<TransferBody> {
  const body: unknown = await request.json().catch(() => null);
  const fields =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  return {
    newOwnerMemberId: asString(fields.newOwnerMemberId)?.trim() ?? "",
    code: asString(fields.code),
    emailOtp: asString(fields.emailOtp),
    signature: asString(fields.signature),
  };
}

type Context = { params: Promise<{ organizationId: string }> };

const UNAUTHORIZED = (): NextResponse =>
  NextResponse.json({ error: "Unauthorized" }, { status: 401 });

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
      return UNAUTHORIZED();
    }

    const body = await readBody(request);
    const { newOwnerMemberId } = body;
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
    // Refused before any code is emailed; checked again just before saving.
    const early = await precheckTransfer(db, params);
    if (early) {
      return refusal(early);
    }

    // Owner, plus the second factors every sensitive action asks for. A first
    // call without codes gets 401 factors_required and an emailed code.
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.orgOwnershipTransfer,
      roleFloor: "owner",
      organizationId,
      body,
      headers: request.headers,
    });
    if (!authorized.ok) {
      return authorized.response;
    }

    const late = await precheckTransfer(db, params);
    if (late) {
      return refusal(late);
    }
    const userId = session.user.id;
    const { token, expiresAt } = await saveRequest({
      organizationId,
      fromUserId: userId,
      toMemberId: newOwnerMemberId,
    });
    // Checked once more with the request saved; a change in between drops it.
    const pending = await openRequest(organizationId);
    if (!pending) {
      return refusal(
        (await precheckTransfer(db, params)) ?? "TARGET_NOT_ADMIN"
      );
    }
    await recordAuditEvent({
      actor: { userId, organizationId, authMethod: "session" },
      action: "org.ownership_transfer_requested",
      resourceType: "member",
      resourceId: newOwnerMemberId,
      after: {
        toMemberId: newOwnerMemberId,
        expiresAt: expiresAt.toISOString(),
      },
      metadata: buildAuditMetadata(request),
    });
    // Not awaited: a slow mail provider must not hold the answer.
    sendRequestNotice({
      organizationId,
      fromUserId: userId,
      toUserId: pending.toUserId,
      token,
      expiresAt,
    }).catch(() => undefined);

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
 * The open request, for the owner and admins: who was asked and until when.
 */
export async function GET(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user?.id) {
      return UNAUTHORIZED();
    }
    const role = await getOrgRole(session.user.id, organizationId);
    if (role !== "owner" && role !== "admin") {
      return NextResponse.json(
        { error: "Only the owner and admins can see this.", code: "forbidden" },
        { status: 403 }
      );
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
      return UNAUTHORIZED();
    }
    if ((await getOrgRole(session.user.id, organizationId)) !== "owner") {
      return refusal("NOT_OWNER");
    }
    const cancelled = await cancelRequest(organizationId);
    if (cancelled) {
      await recordAuditEvent({
        actor: {
          userId: session.user.id,
          organizationId,
          authMethod: "session",
        },
        action: "org.ownership_transfer_cancelled",
        resourceType: "organization",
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
