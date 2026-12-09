// Sliding-window limiter for the integration connection-test routes. In-memory
// per pod, so with several replicas the effective limit is LIMIT * replicas.
// Both routes share one bucket per caller.

import { NextResponse } from "next/server";
import { HttpStatus } from "@/lib/http-status";
import type { ResolvedAuthContext } from "@/lib/middleware/auth-helpers";
import { createSlidingWindowLimiter } from "@/lib/rate-limit/sliding-window";
import { applyRateLimitHeaders } from "@/lib/rate-limit-headers";
import type { SafeFetchCaller } from "@/lib/safe-fetch";

const WINDOW_MS = 60_000;
const LIMIT = 20;

const limiter = createSlidingWindowLimiter({
  limit: LIMIT,
  windowMs: WINDOW_MS,
});

function rateLimitKey(auth: ResolvedAuthContext): string {
  if (auth.userId) {
    return `user:${auth.userId}`;
  }
  if (auth.apiKeyId) {
    return `apikey:${auth.apiKeyId}`;
  }
  return `org:${auth.organizationId ?? "unknown"}`;
}

/** Returns a 429 response when the caller is over the limit, else null. */
export function integrationTestRateLimitResponse(
  auth: ResolvedAuthContext
): NextResponse | null {
  const result = limiter.check(rateLimitKey(auth));
  if (result.allowed) {
    return null;
  }
  return applyRateLimitHeaders(
    NextResponse.json(
      { error: "Too many connection tests. Please try again shortly." },
      { status: HttpStatus.TOO_MANY_REQUESTS }
    ),
    result
  );
}

/** Caller ids attached to blocked-connection security events. */
export function integrationTestCaller(
  auth: ResolvedAuthContext,
  integrationType: string,
  integrationId?: string
): SafeFetchCaller {
  const caller: SafeFetchCaller = {
    authMethod: auth.authMethod,
    integrationType,
  };
  if (auth.userId) {
    caller.userId = auth.userId;
  }
  if (auth.organizationId) {
    caller.organizationId = auth.organizationId;
  }
  if (integrationId) {
    caller.integrationId = integrationId;
  }
  return caller;
}

// Test-only reset hook. Production code never imports this.
export function __resetIntegrationTestRateLimitForTests(): void {
  limiter.__reset();
}
