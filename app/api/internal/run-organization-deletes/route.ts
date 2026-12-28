import { NextResponse } from "next/server";
import { HttpStatus } from "@/lib/http-status";
import { authenticateInternalService } from "@/lib/internal-service-auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { runDeleteRequests } from "@/lib/org/delete-job";

export const dynamic = "force-dynamic";

/**
 * GET /api/internal/run-organization-deletes
 *
 * Takes the next step of every open delete request: reminds its Owner, deletes
 * the organization when the time is over, tries again or gives up. Called
 * every few minutes by the `run-organization-deletes` CronJob.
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
    return NextResponse.json({ requests: await runDeleteRequests() });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Delete organization] The job failed",
      error,
      { endpoint: "/api/internal/run-organization-deletes", operation: "get" }
    );
    return NextResponse.json(
      { error: "Failed to run the delete requests" },
      { status: HttpStatus.INTERNAL_SERVER_ERROR }
    );
  }
}
