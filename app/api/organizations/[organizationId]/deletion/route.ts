import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { isDeadlock } from "@/lib/db/errors";
import { HttpStatus } from "@/lib/http-status";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import {
  type AuthorizeSession,
  authorizeAction,
  factorDenial,
} from "@/lib/middleware/authorize-action";
import { deleteRefusal } from "@/lib/org/delete-errors";
import { deleteLimiter } from "@/lib/org/delete-limit";
import {
  deleteOrganization,
  findDeleteRefusal,
} from "@/lib/org/delete-organization";
import { readFields } from "@/lib/org/transfer-body";
import { unauthorized } from "@/lib/org/transfer-errors";
import { OrgRoles } from "@/lib/organization/role-label";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { alertHighRiskAudit } from "@/lib/security/audit-alerts";
import { buildAuditMetadata } from "@/lib/security/audit-log";
import { getOrgRole } from "@/lib/security/org-role";

type Context = { params: Promise<{ organizationId: string }> };

type Checked =
  | { ok: false; response: NextResponse }
  | { ok: true; organizationId: string; session: AuthorizeSession };

/**
 * The Owner, from a session that passed every sign-in step, of an organization
 * nothing refuses to delete. Anybody else learns nothing about it.
 */
async function check(request: Request, context: Context): Promise<Checked> {
  const { organizationId } = await context.params;
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user?.id) {
    return { ok: false, response: unauthorized() };
  }
  if ((await getOrgRole(session.user.id, organizationId)) !== OrgRoles.OWNER) {
    return { ok: false, response: deleteRefusal("NOT_OWNER") };
  }
  const { requiresMfa } = session.session as { requiresMfa?: boolean | null };
  if (requiresMfa === true && !isWalletEmail(session.user.email)) {
    const denial = await factorDenial(session, organizationId);
    if (denial) {
      return { ok: false, response: denial };
    }
  }
  const rate = deleteLimiter.check(session.user.id);
  if (!rate.allowed) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Too many attempts. Wait and try again.",
          code: "rate_limited",
        },
        {
          status: HttpStatus.TOO_MANY_REQUESTS,
          headers: { "Retry-After": String(rate.retryAfter) },
        }
      ),
    };
  }
  const refusal = await findDeleteRefusal(organizationId);
  if (refusal) {
    return { ok: false, response: deleteRefusal(refusal) };
  }
  return { ok: true, organizationId, session };
}

function failed(error: unknown, operation: string): NextResponse {
  logSystemError(
    ErrorCategory.DATABASE,
    "[Delete organization] Request failed",
    error,
    { endpoint: "/api/organizations/[organizationId]/deletion", operation }
  );
  return NextResponse.json(
    {
      error:
        "Unexpected error. Check your list of organizations, then try again.",
    },
    { status: HttpStatus.INTERNAL_SERVER_ERROR }
  );
}

/**
 * GET /api/organizations/:organizationId/deletion
 *
 * What would refuse the delete, for the window that opens before it: the
 * organization's content and plan, then the Owner's missing second factor.
 * Sends no code.
 */
export async function GET(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const checked = await check(request, context);
    if (!checked.ok) {
      return checked.response;
    }
    const denial = await factorDenial(checked.session, checked.organizationId);
    return denial ?? NextResponse.json({ deletable: true });
  } catch (error) {
    return failed(error, "check");
  }
}

/**
 * POST /api/organizations/:organizationId/deletion
 *
 * Deletes the organization, all of it or nothing. Session only, behind the
 * Owner's step-up (authenticator and email code, or a wallet signature),
 * valid for this organization only.
 */
export async function POST(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const checked = await check(request, context);
    if (!checked.ok) {
      return checked.response;
    }
    const { organizationId, session } = checked;
    const { factors } = await readFields(request);
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.orgDelete,
      roleFloor: OrgRoles.OWNER,
      organizationId,
      body: factors,
      headers: request.headers,
    });
    if (!authorized.ok) {
      return authorized.response;
    }

    const refusal = await deleteOrganization({
      organizationId,
      user: session.user,
      metadata: buildAuditMetadata(request),
    });
    if (refusal) {
      return deleteRefusal(refusal);
    }
    alertHighRiskAudit({
      action: AUDIT_ACTIONS.orgDeleted,
      actorUserId: session.user.id,
      actorLabel: session.user.email,
      organizationId,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
    });
    return NextResponse.json({ deleted: true });
  } catch (error) {
    // Another change to the same people won; everything here was undone.
    if (isDeadlock(error)) {
      return NextResponse.json(
        {
          error:
            "Something else in this organization changed at the same moment, so it was not deleted. Try again.",
          code: "organization_busy",
        },
        { status: HttpStatus.CONFLICT }
      );
    }
    return failed(error, "delete");
  }
}
