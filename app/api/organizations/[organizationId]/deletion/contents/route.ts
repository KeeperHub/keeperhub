import { NextResponse } from "next/server";
import { HttpStatus } from "@/lib/http-status";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { checkOwner, type DeletionContext } from "@/lib/org/delete-check";
import { readContents } from "@/lib/org/delete-contents";
import { contentsLimiter } from "@/lib/org/delete-limit";

/**
 * GET /api/organizations/:organizationId/deletion/contents
 *
 * What the Owner still has to empty, end or pay in the organization: money on
 * every main network, payments on their way, plan and invoices. Only reads.
 */
export async function GET(
  request: Request,
  context: DeletionContext
): Promise<NextResponse> {
  try {
    const checked = await checkOwner(request, context, contentsLimiter);
    if (!checked.ok) {
      return checked.response;
    }
    return NextResponse.json(await readContents(checked.organizationId));
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Delete organization] Could not read the contents",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/deletion/contents",
        operation: "get",
      }
    );
    return NextResponse.json(
      { error: "We could not check what is still in it. Try again later." },
      { status: HttpStatus.INTERNAL_SERVER_ERROR }
    );
  }
}
