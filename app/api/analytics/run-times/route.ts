import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { getRunTimes } from "@/lib/analytics/run-times";
import { timeLimitResponse } from "@/lib/analytics/time-limit";
import { parseTimeRange, parseTimeZone } from "@/lib/analytics/time-range";
import type { RunTimesMetric } from "@/lib/analytics/types";
import { apiError } from "@/lib/api-error";
import { SCOPE_MCP_READ } from "@/lib/mcp/oauth-scopes";
import { resolveOrganizationId } from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";

const METRICS: readonly RunTimesMetric[] = ["startup", "execution", "total"];

function isMetric(value: string | null): value is RunTimesMetric {
  return METRICS.includes(value as RunTimesMetric);
}

export async function GET(req: NextRequest): Promise<Response> {
  const authCtx = await resolveOrganizationId(req);
  if ("error" in authCtx) {
    return NextResponse.json(
      { error: authCtx.error },
      { status: authCtx.status }
    );
  }
  const scopeError = requireScope(authCtx.scope, SCOPE_MCP_READ, {
    credentialType: authCtx.authMethod,
  });
  if (scopeError) {
    return scopeError;
  }

  try {
    const params = req.nextUrl.searchParams;
    const metric = params.get("metric");
    if (!isMetric(metric)) {
      return NextResponse.json(
        { error: `metric must be one of: ${METRICS.join(", ")}` },
        { status: 400 }
      );
    }
    const runTimes = await getRunTimes({
      organizationId: authCtx.organizationId,
      metric,
      range: parseTimeRange(params.get("range")),
      customStart: params.get("customStart") ?? undefined,
      customEnd: params.get("customEnd") ?? undefined,
      projectId: params.get("projectId") ?? undefined,
      timeZone: parseTimeZone(params.get("tz")),
    });
    return NextResponse.json(runTimes);
  } catch (error: unknown) {
    return (
      timeLimitResponse(error) ?? apiError(error, "Failed to fetch run times")
    );
  }
}
