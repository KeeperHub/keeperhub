import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { HttpStatus } from "@/lib/http-status";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import type { DeletionContext } from "@/lib/org/delete-check";
import { deleteState, openDeleteRequest } from "@/lib/org/delete-request";
import type { OrganizationNotice } from "@/lib/org/delete-request-types";
import { unauthorized } from "@/lib/org/transfer-errors";
import { OrgRoles } from "@/lib/organization/role-label";
import { getOrgRole } from "@/lib/security/org-role";

/**
 * GET /api/organizations/:organizationId/deletion/request
 *
 * What the banner on every page tells the members: the open delete request, or
 * that everything in the organization is stopped.
 */
export async function GET(
  request: Request,
  context: DeletionContext
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user?.id) {
      return unauthorized();
    }
    const role = await getOrgRole(session.user.id, organizationId);
    if (!role) {
      return NextResponse.json(
        { error: "Organization not found" },
        { status: HttpStatus.NOT_FOUND }
      );
    }
    const open = await openDeleteRequest(organizationId);
    const [org] = await db
      .select({ haltedAt: organization.haltedAt })
      .from(organization)
      .where(and(eq(organization.id, organizationId)))
      .limit(1);
    const answer: OrganizationNotice = {
      deletion: open?.toldAt
        ? {
            ...deleteState(open),
            requesterName: open.requesterName,
            canCancel: role === OrgRoles.OWNER,
          }
        : null,
      stopped: org?.haltedAt != null && !open?.haltedAt,
      canReset: role === OrgRoles.OWNER || role === OrgRoles.ADMIN,
    };
    return NextResponse.json(answer, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Delete organization] Could not read the request",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/deletion/request",
        operation: "get",
      }
    );
    return NextResponse.json(
      { error: "Could not read the state of the organization" },
      { status: HttpStatus.INTERNAL_SERVER_ERROR }
    );
  }
}
