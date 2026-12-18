import { HttpStatus } from "@/lib/http-status";
import "server-only";

import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { directExecutions } from "@/lib/db/schema";
import { SCOPE_MCP_READ } from "@/lib/mcp/oauth-scopes";
import { requireScope } from "@/lib/middleware/require-scope";
import { applyRateLimitHeaders } from "@/lib/rate-limit-headers";
import { validateApiKey } from "../../_lib/auth";
import { checkRateLimit } from "../../_lib/rate-limit";
import { buildRequestedCall } from "../../_lib/requested-call";
import { rejectSimulateQuery } from "../../_lib/simulate-flag";
import type { ExecutionStatusResponse } from "../../_lib/types";

// Seconds a client should wait before polling status again while the execution
// is still in flight. Terminal executions return 0 to tell clients to stop.
const POLL_INTERVAL_HINT_SECONDS = 2;
const TERMINAL_STATUSES = new Set(["completed", "failed"]);

export async function GET(
  request: Request,
  { params }: { params: Promise<{ executionId: string }> }
): Promise<NextResponse> {
  const apiKeyCtx = await validateApiKey(request);
  if ("error" in apiKeyCtx) {
    return NextResponse.json(
      { error: apiKeyCtx.error },
      { status: apiKeyCtx.status }
    );
  }

  // #2004: ?simulate= is refused rather than ignored on every /api/execute/*
  // route. This endpoint is read-only, so a dry run has nothing to mean here
  // -- there is exactly one shape of status request.
  const simulateQuery = rejectSimulateQuery(request);
  if (simulateQuery) {
    return simulateQuery;
  }

  const scopeError = requireScope(apiKeyCtx.scope, SCOPE_MCP_READ, {
    organizationId: apiKeyCtx.organizationId,
    credentialId: apiKeyCtx.apiKeyId,
    credentialType: apiKeyCtx.credentialType,
    endpoint: "/api/execute/[executionId]/status",
  });
  if (scopeError) {
    return scopeError;
  }

  const rateLimit = checkRateLimit(apiKeyCtx.apiKeyId);
  if (!rateLimit.allowed) {
    return applyRateLimitHeaders(
      NextResponse.json(
        { error: "Rate limit exceeded" },
        { status: HttpStatus.TOO_MANY_REQUESTS }
      ),
      rateLimit
    );
  }

  const { executionId } = await params;

  const executions = await db
    .select()
    .from(directExecutions)
    .where(
      and(
        eq(directExecutions.id, executionId),
        eq(directExecutions.organizationId, apiKeyCtx.organizationId)
      )
    )
    .limit(1);

  const execution = executions[0];

  if (!execution) {
    // The request already consumed a rate-limit slot, so advertise its state.
    return applyRateLimitHeaders(
      NextResponse.json(
        { error: "Execution not found" },
        { status: HttpStatus.NOT_FOUND }
      ),
      rateLimit
    );
  }

  const output = execution.output as Record<string, unknown> | null;
  const status = execution.status as ExecutionStatusResponse["status"];
  const pollIntervalHint = TERMINAL_STATUSES.has(status)
    ? 0
    : POLL_INTERVAL_HINT_SECONDS;

  const response: ExecutionStatusResponse = {
    executionId: execution.id,
    status,
    pollIntervalHint,
    type: execution.type,
    transactionHash: execution.transactionHash,
    transactionLink: (output?.transactionLink as string) ?? null,
    sponsored: Boolean(output?.sponsored),
    receipts: execution.receipts,
    result: output ?? null,
    error: execution.error,
    gasUsedWei: execution.gasUsedWei,
    gasPriceWei: execution.gasPriceWei,
    estimatedCostUsd: execution.estimatedCostUsd,
    retryCount: execution.retryCount,
    network: execution.network,
    requestedCall: buildRequestedCall(execution.type, execution.input),
    createdAt: execution.createdAt.toISOString(),
    completedAt: execution.completedAt?.toISOString() ?? null,
  };

  return applyRateLimitHeaders(NextResponse.json(response), rateLimit, {
    pollIntervalHint,
  });
}
