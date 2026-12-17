import { NextResponse } from "next/server";
import { createSlidingWindowLimiter } from "@/lib/rate-limit/sliding-window";
import { applyRateLimitHeaders } from "@/lib/rate-limit-headers";
import {
  authorizeRpcRequest,
  failureResponse,
  invalidBodyResponse,
  RpcAccess,
  readJson,
  serverErrorResponse,
  verifyRpcUrlsBody,
} from "@/lib/rpc/engine/org/http";
import { checkUnsavedRpcUrls } from "@/lib/rpc/engine/org/service";

const ENDPOINT = "/api/organizations/[organizationId]/rpc-configs/verify";

// Each URL is a request to a host the caller chose, so tests are counted per
// URL, per member of the organization.
const limiter = createSlidingWindowLimiter({ limit: 30, windowMs: 60_000 });

type RouteContext = { params: Promise<{ organizationId: string }> };

export async function POST(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const caller = await authorizeRpcRequest(
      request,
      organizationId,
      RpcAccess.WRITE
    );
    if (caller instanceof NextResponse) {
      return caller;
    }
    const parsed = verifyRpcUrlsBody.safeParse(await readJson(request));
    if (!parsed.success) {
      return invalidBodyResponse(parsed.error);
    }

    const urlCount = Object.values(parsed.data.urls).filter(Boolean).length;
    const limit = limiter.check(`${organizationId}:${caller.userId}`, urlCount);
    if (!limit.allowed) {
      return applyRateLimitHeaders(
        NextResponse.json(
          { error: "Too many connection tests. Try again shortly." },
          { status: 429 }
        ),
        limit
      );
    }

    const result = await checkUnsavedRpcUrls(parsed.data);
    if (!result.ok) {
      return failureResponse(result);
    }
    return NextResponse.json({
      allOk: result.allOk,
      verification: result.verification,
    });
  } catch (error) {
    return serverErrorResponse(error, ENDPOINT, "Failed to test RPC URLs");
  }
}
