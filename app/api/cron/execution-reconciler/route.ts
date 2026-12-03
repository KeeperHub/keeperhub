/**
 * Settles executions stuck in `unconfirmed`: a transaction was broadcast, but
 * the chain had not answered by the time the request had to. Covers both
 * direct executions and workflow runs. Re-reads each receipt and moves the row
 * to completed or failed once the outcome is known, or to failed once a
 * transaction has been absent from every endpoint for long enough that it can
 * only have been dropped.
 *
 * Deployment: invoked by the `execution-reconciler` Kubernetes CronJob (the
 * job of that name in `deploy/keeperhub-stack/{prod,staging}/values.yaml`,
 * which runs `deploy/scripts/reaper.sh` against this path) every two minutes.
 * Authorized via the internal-service HMAC scheme (`X-KH-Caller`,
 * `X-KH-Timestamp`, `X-KH-Signature` signed with
 * `INTERNAL_SERVICE_HMAC_SECRET`) through `authenticateInternalService`, the
 * same mechanism the reaper CronJob uses. Fails closed when the signature does
 * not verify; there is no NODE_ENV bypass.
 */

import {
  alertStrandedCredits,
  JOB_STATEMENT_TIMEOUT_MS,
  sweepOwedChargesOfFreeRuns,
} from "@/lib/billing/payg/refund";
import { reconcileUnconfirmedExecutions } from "@/lib/execute/reconcile-executions";
import { authenticateInternalService } from "@/lib/internal-service-auth";
import { ErrorCategory, logSystemError, logSystemWarn } from "@/lib/logging";

export const dynamic = "force-dynamic";

// A credit job slower than this is reported, so growth shows before its statement timeout.
const SLOW_CREDIT_JOB_MS = 2000;

/** Runs one PAYG credit job; a failure is logged and never stops the reconcile or the other job. */
async function creditJob(
  name: string,
  retry: string,
  job: () => Promise<unknown>
): Promise<void> {
  const started = Date.now();
  const labels = (durationMs: number): Record<string, string> => ({
    endpoint: "/api/cron/execution-reconciler",
    duration_ms: String(durationMs),
  });
  try {
    await job();
    const durationMs = Date.now() - started;
    if (durationMs > SLOW_CREDIT_JOB_MS) {
      const message = `[PAYG] The ${name} took over ${SLOW_CREDIT_JOB_MS / 1000} s; each statement is cut off at ${JOB_STATEMENT_TIMEOUT_MS / 1000} s`;
      logSystemWarn(
        ErrorCategory.BILLING,
        message,
        new Error(message),
        labels(durationMs)
      );
    }
  } catch (error) {
    logSystemError(
      ErrorCategory.BILLING,
      `[PAYG] The ${name} failed; ${retry} retries it`,
      error,
      labels(Date.now() - started)
    );
  }
}

export async function GET(request: Request): Promise<Response> {
  const auth = await authenticateInternalService(request);
  if (!auth.authenticated) {
    return Response.json(
      { error: auth.error ?? "Unauthorized" },
      { status: auth.status }
    );
  }

  // One clock for the pass: the report job's minute gate reads when the pass started (cron 1-59/2).
  const passStartedAt = new Date();
  // Each job in its own try: one failing never skips the others.
  try {
    const summary = await reconcileUnconfirmedExecutions();
    return Response.json(summary);
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "Failed to reconcile unconfirmed executions",
      error,
      { endpoint: "/api/cron/execution-reconciler" }
    );
    return Response.json({ error: "reconcile failed" }, { status: 500 });
  } finally {
    await creditJob("credit repair sweep", "the next pass", () =>
      sweepOwedChargesOfFreeRuns(passStartedAt)
    );
    await creditJob("stranded credit report", "the next report pass", () =>
      alertStrandedCredits(passStartedAt)
    );
  }
}
