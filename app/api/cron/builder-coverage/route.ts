// GET /api/cron/builder-coverage, run daily by the builder-coverage CronJob (scheduler HMAC only).
// 200 with each chain's status, failed runs included (they alert); 500 only on a database error.

import { authenticateInternalService } from "@/lib/internal-service-auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  type BuilderCoverageChainStatus,
  runBuilderCoverage,
} from "@/lib/web3/bundles/builder-coverage-job";

export const dynamic = "force-dynamic";

type BuilderCoverageResponse = { chains: BuilderCoverageChainStatus[] };

export async function GET(request: Request): Promise<Response> {
  const auth = await authenticateInternalService(request);
  if (!auth.authenticated) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  if (auth.caller !== "scheduler") {
    return Response.json(
      { error: "This endpoint is only callable by the scheduler." },
      { status: 403 }
    );
  }

  try {
    const body: BuilderCoverageResponse = {
      chains: await runBuilderCoverage(),
    };
    return Response.json(body);
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[BuilderCoverage] Run failed",
      error,
      { endpoint: "/api/cron/builder-coverage" }
    );
    return Response.json({ error: "builder coverage failed" }, { status: 500 });
  }
}
