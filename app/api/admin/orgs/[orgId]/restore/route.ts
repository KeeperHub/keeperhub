import { NextResponse } from "next/server";
import { isUniqueViolation } from "@/lib/db/errors";
import { HttpStatus } from "@/lib/http-status";
import { authenticateKhAdmin } from "@/lib/kh-admin-auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  type RestoreRefusal,
  restoreOrganization,
} from "@/lib/org/restore-organization";
import { buildAuditMetadata } from "@/lib/security/audit-log";

const ERRORS: Record<RestoreRefusal, string> = {
  not_found: "Organization not found",
  not_deleted: "Organization is not deleted",
  too_late: "Organization was deleted too long ago to be restored",
  no_record: "The audit log has no record of its members",
  owner_closed: "The account of its Owner is closed",
};

/**
 * POST /api/admin/orgs/:orgId/restore
 *
 * Support brings a deleted organization back, after confirming who its Owner
 * was. It stays halted. The Owner still has to reset the circuit breaker, turn
 * on the workflows named in the answer, and make new API keys and agent
 * connections.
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
    const result = await restoreOrganization(
      orgId,
      buildAuditMetadata(request)
    );
    if (!result.ok) {
      return NextResponse.json(
        { error: ERRORS[result.refusal], code: result.refusal },
        {
          status:
            result.refusal === "not_found"
              ? HttpStatus.NOT_FOUND
              : HttpStatus.CONFLICT,
        }
      );
    }
    const { ok: _, ...restored } = result;
    return NextResponse.json({ orgId, halted: true, ...restored });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return NextResponse.json(
        { error: "Its short name was just taken. Try again." },
        { status: HttpStatus.CONFLICT }
      );
    }
    logSystemError(
      ErrorCategory.DATABASE,
      "[Admin] Failed to restore org",
      error,
      { orgId }
    );
    return NextResponse.json(
      { error: "Internal server error" },
      { status: HttpStatus.INTERNAL_SERVER_ERROR }
    );
  }
}
