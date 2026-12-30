import { NextResponse } from "next/server";
import { HttpStatus } from "@/lib/http-status";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { cancelDelete } from "@/lib/org/delete-cancel";
import { cancelLinkLimiter } from "@/lib/org/delete-limit";
import {
  deleteRequestByToken,
  openDeleteRequest,
} from "@/lib/org/delete-request";
import type { DeletionLinkState } from "@/lib/org/delete-request-types";
import { buildAuditMetadata } from "@/lib/security/audit-log";
import { getRequestSourceIp } from "@/lib/security/request-attribution";

type Context = { params: Promise<{ token: string }> };

type Found = NonNullable<Awaited<ReturnType<typeof deleteRequestByToken>>>;

/** What the link is about now. An old one must not say that all is well. */
async function stateOf({
  request,
  isDeleted,
}: Found): Promise<DeletionLinkState> {
  if (request.status === "open") {
    return "open";
  }
  if (isDeleted) {
    return "deleted";
  }
  if (await openDeleteRequest(request.organizationId)) {
    return "newer";
  }
  if (request.status === "deleted") {
    return "restored";
  }
  return request.status === "cancelled" ? "cancelled" : "over";
}

const notValid = (): NextResponse =>
  NextResponse.json(
    { error: "This link is not valid.", code: "not_valid" },
    { status: HttpStatus.NOT_FOUND }
  );

function tooMany(request: Request): NextResponse | null {
  const rate = cancelLinkLimiter.check(
    getRequestSourceIp(request) ?? "unknown"
  );
  return rate.allowed
    ? null
    : NextResponse.json(
        {
          error: "Too many attempts. Wait and try again.",
          code: "rate_limited",
        },
        {
          status: HttpStatus.TOO_MANY_REQUESTS,
          headers: { "Retry-After": String(rate.retryAfter) },
        }
      );
}

function failed(error: unknown, operation: string): NextResponse {
  logSystemError(
    ErrorCategory.DATABASE,
    "[Delete organization] The link in the email failed",
    error,
    { endpoint: "/api/organization-deletions/[token]", operation }
  );
  return NextResponse.json(
    { error: "Unexpected error. Try again." },
    { status: HttpStatus.INTERNAL_SERVER_ERROR }
  );
}

/**
 * GET /api/organization-deletions/:token
 *
 * What the link in the email is about. Changes nothing, because mail scanners
 * open links by themselves.
 */
export async function GET(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const limited = tooMany(request);
    if (limited) {
      return limited;
    }
    const found = await deleteRequestByToken((await context.params).token);
    return found
      ? NextResponse.json(
          {
            state: await stateOf(found),
            organizationName: found.organizationName,
            deleteAfter: found.request.deleteAfter.toISOString(),
          },
          { headers: { "Cache-Control": "no-store" } }
        )
      : notValid();
  } catch (error) {
    return failed(error, "get");
  }
}

/**
 * POST /api/organization-deletions/:token
 *
 * Cancels the request without signing in, for an Owner who cannot get into
 * the account any more. The link can do nothing else.
 */
export async function POST(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const limited = tooMany(request);
    if (limited) {
      return limited;
    }
    const { token } = await context.params;
    const found = await deleteRequestByToken(token);
    if (!found) {
      return notValid();
    }
    if (found.request.status === "open") {
      await cancelDelete(
        found.request,
        {
          userId: null,
          authMethod: "email-link",
          actorLabel: "Link in the email to the Owner",
        },
        "with the link in the email",
        buildAuditMetadata(request)
      );
    }
    const now = await deleteRequestByToken(token);
    return NextResponse.json({
      state: now ? await stateOf(now) : "over",
      organizationName: found.organizationName,
    });
  } catch (error) {
    return failed(error, "cancel");
  }
}
