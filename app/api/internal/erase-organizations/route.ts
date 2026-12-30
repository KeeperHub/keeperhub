import { NextResponse } from "next/server";
import { HttpStatus } from "@/lib/http-status";
import { authenticateInternalService } from "@/lib/internal-service-auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { eraseDeletedOrganizations } from "@/lib/org/erase-organization";

export const dynamic = "force-dynamic";

/**
 * GET /api/internal/erase-organizations
 *
 * Erases the data of organizations that were deleted 30 days ago or more, once
 * their last bill is paid. Called daily by the `erase-organizations` CronJob.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const auth = await authenticateInternalService(request);
  if (!auth.authenticated) {
    return NextResponse.json(
      { error: auth.error ?? "Unauthorized" },
      { status: auth.status }
    );
  }
  try {
    const organizations = await eraseDeletedOrganizations();
    return NextResponse.json({ organizations });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Erase organization] The job failed",
      error,
      { endpoint: "/api/internal/erase-organizations", operation: "get" }
    );
    return NextResponse.json(
      { error: "Failed to erase deleted organizations" },
      { status: HttpStatus.INTERNAL_SERVER_ERROR }
    );
  }
}
