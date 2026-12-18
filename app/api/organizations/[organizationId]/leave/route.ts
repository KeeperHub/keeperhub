import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { hashSessionToken } from "@/lib/auth-session-token-hash";
import { db } from "@/lib/db";
import { mcpOauthRefreshTokens, member, sessions } from "@/lib/db/schema";
import { ErrorCategory, logSystemError, logSystemWarn } from "@/lib/logging";
import { getActiveOrgId } from "@/lib/middleware/org-context";
import { includesOwner } from "@/lib/org/assignable-role";
import {
  isKeepsOwnerRefusal,
  KEEPS_OWNER_MESSAGE,
} from "@/lib/org/keeps-owner";
import { OWNER_CANNOT_LEAVE } from "@/lib/org/leave-copy";
import {
  ArnSegment,
  Capability,
  type PolicyRole,
  toPolicyRole,
} from "@/lib/policy";
import { enforceControlPlane } from "@/lib/policy/control-plane";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { getOrgRole } from "@/lib/security/org-role";

type LeaveError = "NOT_MEMBER" | "OWNER_MUST_TRANSFER";

type LeaveResult = { success: true } | { success: false; error: LeaveError };

// Nothing is removed on any of these.
const ERRORS: Record<
  LeaveError,
  { message: string; status: number; code: string }
> = {
  NOT_MEMBER: {
    message: "You are not a member of this organization",
    status: 403,
    code: "not_member",
  },
  OWNER_MUST_TRANSFER: {
    message: OWNER_CANNOT_LEAVE,
    status: 409,
    code: "owner_must_transfer",
  },
};

/**
 * POST /api/organizations/:organizationId/leave
 *
 * Leave the organization. The owner cannot: ownership moves only through the
 * transfer request (step-up, then the admin accepts by email). No body.
 */
/** The caller's role, or nothing when it cannot be established. */
async function leaveRoleOf(
  userId: string,
  organizationId: string
): Promise<PolicyRole | null> {
  // Not defaulted to member: a role this build does not recognise, or no
  // membership at all, is not the least authority, it is an unknown actor.
  return toPolicyRole(await getOrgRole(userId, organizationId));
}

export async function POST(
  request: Request,
  context: { params: Promise<{ organizationId: string }> }
) {
  try {
    const { organizationId } = await context.params;

    const session = await auth.api.getSession({
      headers: request.headers,
    });

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // KEEP-239: better-auth's adapter wrapper rewrites session.token back to
    // the raw cookie/bearer value before returning it from getSession. The
    // column itself holds sha256(token), so any direct drizzle query against
    // sessions.token must hash first.
    const sessionToken = session.session?.token;
    if (!sessionToken) {
      return NextResponse.json(
        { error: "Session token not found" },
        { status: 401 }
      );
    }

    // Leaving is a membership change, so a rule about who may leave, or about
    // who must hand ownership on before they do, reaches it here.
    const role = await leaveRoleOf(session.user.id, organizationId);
    if (role === null) {
      return NextResponse.json(
        { error: "You are not a member of this organization" },
        { status: 403 }
      );
    }

    const policyRefusal = await enforceControlPlane({
      organizationId,
      userId: session.user.id,
      role,
      capability: Capability.MEMBER_REMOVE,
      resource: { type: ArnSegment.MEMBER, id: session.user.id },
    });
    if (policyRefusal) {
      return policyRefusal;
    }

    const result = await db.transaction(async (tx): Promise<LeaveResult> => {
      const [currentMember] = await tx
        .select({ id: member.id, role: member.role })
        .from(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, session.user.id)
          )
        )
        .limit(1)
        // Locked: an accept committing meanwhile must not be deleted.
        .for("update");

      if (!currentMember) {
        return { success: false, error: "NOT_MEMBER" };
      }

      if (includesOwner(currentMember.role)) {
        return { success: false, error: "OWNER_MUST_TRANSFER" };
      }

      await tx.delete(member).where(eq(member.id, currentMember.id));

      // Revoke this user's MCP OAuth refresh tokens for the org they are
      // leaving so their long-lived tokens cannot be cycled into fresh
      // org-scoped access after they no longer belong to it.
      await tx
        .delete(mcpOauthRefreshTokens)
        .where(
          and(
            eq(mcpOauthRefreshTokens.userId, session.user.id),
            eq(mcpOauthRefreshTokens.organizationId, organizationId)
          )
        );

      if (getActiveOrgId(session) === organizationId) {
        await tx
          .update(sessions)
          .set({ activeOrganizationId: null })
          .where(eq(sessions.token, hashSessionToken(sessionToken)));
      }

      return { success: true };
    });

    if (!result.success) {
      const { message, status, code } = ERRORS[result.error];
      return NextResponse.json({ error: message, code }, { status });
    }

    await recordAuditEvent({
      actor: {
        userId: session.user.id,
        organizationId,
        authMethod: "session",
      },
      action: AUDIT_ACTIONS.memberLeft,
      resourceType: AUDIT_RESOURCE_TYPES.member,
      resourceId: session.user.id,
      metadata: buildAuditMetadata(request),
    });

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (err) {
    // Backstop: the role is read under lock above, so this should not happen.
    if (isKeepsOwnerRefusal(err)) {
      logSystemWarn(
        ErrorCategory.DATABASE,
        "[Org] Refused a leave that would leave no Owner",
        err
      );
      return NextResponse.json(
        { error: KEEPS_OWNER_MESSAGE, code: "ORGANIZATION_MUST_KEEP_OWNER" },
        { status: 409 }
      );
    }
    logSystemError(ErrorCategory.DATABASE, "Leave organization failed", err, {
      endpoint: "/api/organizations/[organizationId]/leave",
      operation: "leave",
    });
    return NextResponse.json(
      { error: "Failed to leave organization" },
      { status: 500 }
    );
  }
}
