import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { isDeadlock } from "@/lib/db/errors";
import { organization, users } from "@/lib/db/schema";
import { HttpStatus } from "@/lib/http-status";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import {
  authorizeAction,
  factorDenial,
} from "@/lib/middleware/authorize-action";
import { deliverableAddress } from "@/lib/notifications/deliverable-address";
import { cancelDelete } from "@/lib/org/delete-cancel";
import { checkOwner, type DeletionContext } from "@/lib/org/delete-check";
import { deleteRefusal, type Refusal } from "@/lib/org/delete-errors";
import {
  canDeleteAtOnce,
  deleteOrganization,
} from "@/lib/org/delete-organization";
import { openDeleteRequest } from "@/lib/org/delete-request";
import { waitMs } from "@/lib/org/delete-settings";
import {
  mustBeSolvedFirst,
  startDelete,
  startRefusal,
} from "@/lib/org/delete-start";
import { readUnpaid } from "@/lib/org/read-unpaid";
import { asString, readFields } from "@/lib/org/transfer-body";
import { OrgRoles } from "@/lib/organization/role-label";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { alertHighRiskAudit } from "@/lib/security/audit-alerts";
import { buildAuditMetadata } from "@/lib/security/audit-log";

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

async function organizationName(organizationId: string): Promise<string> {
  const [row] = await db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  return row?.name ?? "";
}

/** Before any code: an email must reach the Owner, and a plan is ended first. */
async function earlyRefusal(
  organizationId: string,
  userId: string
): Promise<Refusal | null> {
  return (await emailAddressOf(userId))
    ? mustBeSolvedFirst(await readUnpaid(organizationId))
    : "NO_ADDRESS";
}

/** Where the Owner can be told, or null. */
async function emailAddressOf(userId: string): Promise<string | null> {
  const [row] = await db
    .select({
      email: users.email,
      emailVerified: users.emailVerified,
      stepUpEmail: users.stepUpEmail,
      name: users.name,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ? deliverableAddress(row) : null;
}

/**
 * GET /api/organizations/:organizationId/deletion
 *
 * What would refuse a delete, for the window that opens before it, and whether
 * it happens at once or after the wait. Sends no code. What is still in the
 * organization is read by /deletion/contents, which is slow.
 */
export async function GET(
  request: Request,
  context: DeletionContext
): Promise<NextResponse> {
  try {
    const checked = await checkOwner(request, context);
    if (!checked.ok) {
      return checked.response;
    }
    const { organizationId, session } = checked;
    const refused = await startRefusal(organizationId);
    if (refused) {
      return refused;
    }
    const denial = await factorDenial(session, organizationId);
    if (denial) {
      return denial;
    }
    if (await canDeleteAtOnce(organizationId)) {
      return NextResponse.json({ atOnce: true });
    }
    const early = await earlyRefusal(organizationId, session.user.id);
    return early
      ? deleteRefusal(early)
      : NextResponse.json({
          atOnce: false,
          // About when it would be, for the window.
          deleteAfter: new Date(Date.now() + waitMs()).toISOString(),
        });
  } catch (error) {
    return failed(error, "check");
  }
}

/**
 * POST /api/organizations/:organizationId/deletion
 *
 * Deletes an organization that was never used, or starts the wait before the
 * delete of any other one. Session only, with the organization's name, and
 * behind the Owner's step-up (authenticator and email code, or a wallet
 * signature), valid for this organization only.
 */
export async function POST(
  request: Request,
  context: DeletionContext
): Promise<NextResponse> {
  try {
    const checked = await checkOwner(request, context);
    if (!checked.ok) {
      return checked.response;
    }
    const { organizationId, session } = checked;
    const refused = await startRefusal(organizationId);
    if (refused) {
      return refused;
    }
    const { fields, factors } = await readFields(request);
    const name = await organizationName(organizationId);
    if (asString(fields.name)?.trim() !== name.trim()) {
      return deleteRefusal("WRONG_NAME");
    }
    const atOnce = await canDeleteAtOnce(organizationId);
    if (!atOnce) {
      if (fields.confirmed !== true) {
        return deleteRefusal("NOT_CONFIRMED");
      }
      const early = await earlyRefusal(organizationId, session.user.id);
      if (early) {
        return deleteRefusal(early);
      }
    }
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

    const metadata = buildAuditMetadata(request);
    if (!atOnce) {
      const started = await startDelete({
        organizationId,
        organizationName: name,
        user: session.user,
        metadata,
      });
      return typeof started === "string"
        ? deleteRefusal(started)
        : NextResponse.json({
            deleted: false,
            deleteAfter: started.deleteAfter.toISOString(),
          });
    }

    const refusal = await deleteOrganization({
      organizationId,
      user: session.user,
      metadata,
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

/**
 * DELETE /api/organizations/:organizationId/deletion
 *
 * The Owner cancels the open request. No code is asked: it only keeps the
 * organization.
 */
export async function DELETE(
  request: Request,
  context: DeletionContext
): Promise<NextResponse> {
  try {
    // Without the limit: used up by somebody else, it would hold back the one
    // call that keeps the organization.
    const checked = await checkOwner(request, context, null);
    if (!checked.ok) {
      return checked.response;
    }
    const { user } = checked.session;
    const open = await openDeleteRequest(checked.organizationId);
    const cancelled =
      open &&
      (await cancelDelete(
        open,
        { userId: user.id, authMethod: "session", actorLabel: user.email },
        "in the app",
        buildAuditMetadata(request)
      ));
    return cancelled
      ? NextResponse.json({
          cancelled: true,
          planUntil: cancelled.planUntil?.toISOString() ?? null,
        })
      : NextResponse.json(
          {
            error: "There is no deletion to cancel any more.",
            code: "no_request",
          },
          { status: HttpStatus.NOT_FOUND }
        );
  } catch (error) {
    return failed(error, "cancel");
  }
}
