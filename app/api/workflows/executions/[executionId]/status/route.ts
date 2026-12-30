import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { workflowExecutionLogs } from "@/lib/db/schema";
import {
  isErrorStatus,
  type NodeExecutionStatus,
} from "@/lib/errors/execution-status";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { createTimer } from "@/lib/metrics";
import { recordStatusPollMetrics } from "@/lib/metrics/instrumentation/api";
import { HttpStatus } from "@/lib/http-status";
import { getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { applyRateLimitHeaders } from "@/lib/rate-limit-headers";
import {
  type AuthorizedExecution,
  type ExecutionStatusPayload,
  type PublicExecutionStatusPayload,
  redactExecutionStatusForPublicView,
  resolveExecutionViewAccess,
} from "@/lib/workflow/execution-access";
import { executionLogNotDeleted } from "@/lib/workflow/soft-delete";
import { runTimesOf } from "@/lib/workflow/startup-times";
import { checkExecutionStatusRateLimit } from "@/lib/workflow/execution-status-rate-limit";
import { stepOutcomeKeysSql } from "@/lib/workflow/executor/run-outcome";
import {
  type NodeOutcome,
  nodeOutcomeOf,
  RUN_OUTCOME_OUTPUT,
  stepPassesOf,
} from "@/lib/workflow/executor/run-outcome-keys";

type NodeStatus = {
  nodeId: string;
  status: NodeExecutionStatus;
  outcome?: NodeOutcome;
};

// Statuses after which there is nothing left to poll for. Mirrors the set the
// share view stops on (components/executions/execution-share-view.tsx).
const TERMINAL_STATUSES = new Set([
  "success",
  "error",
  "system_error",
  "skipped",
  "not_landed",
  "cancelled",
]);
const POLL_INTERVAL_HINT_SECONDS = 2;

function buildStatusPayload(
  execution: AuthorizedExecution,
  nodeStatuses: NodeStatus[]
): ExecutionStatusPayload {
  const runningCount = nodeStatuses.filter((n) => n.status === "running").length;
  const totalSteps = Number.parseInt(execution.totalSteps || "0", 10);
  const completedSteps = Number.parseInt(execution.completedSteps || "0", 10);

  return {
    status: execution.status,
    pollIntervalHint: TERMINAL_STATUSES.has(execution.status)
      ? 0
      : POLL_INTERVAL_HINT_SECONDS,
    nodeStatuses,
    progress: {
      totalSteps,
      completedSteps,
      runningSteps: runningCount,
      currentNodeId: execution.currentNodeId,
      currentNodeName: execution.currentNodeName,
      percentage:
        totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 100) : 0,
    },
    errorContext: isErrorStatus(execution.status)
      ? {
          failedNodeId: execution.currentNodeId,
          lastSuccessfulNodeId: execution.lastSuccessfulNodeId,
          lastSuccessfulNodeName: execution.lastSuccessfulNodeName,
          executionTrace: execution.executionTrace,
          error: execution.error,
        }
      : null,
    transactionHashes: execution.transactionHashes,
    ...runTimesOf(execution, "run"),
  };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ executionId: string }> }
) {
  const timer = createTimer();

  try {
    const { executionId } = await context.params;

    // Resolved once and threaded through both the limiter and the access
    // check: this is the hottest endpoint in the app, and each extra
    // resolution is another api-key/session lookup plus a last_used_at write.
    const authContext = await getDualAuthContext(request, { required: false });

    const rateLimit = checkExecutionStatusRateLimit(request, authContext);
    if (!rateLimit.allowed) {
      recordStatusPollMetrics({
        executionId,
        durationMs: timer(),
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
      });
      const response = NextResponse.json(
        { error: "Too many requests" },
        { status: HttpStatus.TOO_MANY_REQUESTS }
      );
      return applyRateLimitHeaders(response, rateLimit);
    }

    const viewAccess = await resolveExecutionViewAccess(
      request,
      executionId,
      authContext
    );
    if (viewAccess.mode === "invalidAuth") {
      recordStatusPollMetrics({
        executionId,
        durationMs: timer(),
        statusCode: 401,
      });
      return NextResponse.json({ error: viewAccess.error }, { status: 401 });
    }
    if (viewAccess.mode === "notFound") {
      recordStatusPollMetrics({
        executionId,
        durationMs: timer(),
        statusCode: 404,
      });
      return NextResponse.json(
        { error: "Execution not found" },
        { status: 404 }
      );
    }
    if (viewAccess.mode === "accessDenied") {
      recordStatusPollMetrics({
        executionId,
        durationMs: timer(),
        statusCode: 403,
      });
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const { execution } = viewAccess;

    const keys = stepOutcomeKeysSql(workflowExecutionLogs);
    const logs = await db.query.workflowExecutionLogs.findMany({
      // Per-step detail of one run, so a purge hides it here too.
      where: and(
        eq(workflowExecutionLogs.executionId, executionId),
        executionLogNotDeleted()
      ),
      // Only the fields the payload reads; the step bodies can be large.
      columns: {
        nodeId: true,
        nodeType: true,
        status: true,
        iterationIndex: true,
      },
      extras: {
        route: keys.route.as("route"),
        notIncludedReason: keys.notIncludedReason.as("not_included_reason"),
        pending: keys.pending.as("pending"),
        transactionHash: keys.transactionHash.as("transaction_hash"),
      },
    });

    const passesOf = stepPassesOf(logs);
    const nodeStatuses: NodeStatus[] = logs.map((log) => {
      const outcome = nodeOutcomeOf(
        {
          ...log,
          passes: passesOf(log),
          output: {
            [RUN_OUTCOME_OUTPUT.routeKey]: log.route,
            [RUN_OUTCOME_OUTPUT.notIncludedReasonKey]: log.notIncludedReason,
            [RUN_OUTCOME_OUTPUT.pendingKey]: log.pending === true,
            transactionHash: log.transactionHash,
          },
        },
        execution
      );
      return {
        nodeId: log.nodeId,
        status: log.status,
        ...(outcome && { outcome }),
      };
    });

    const full = buildStatusPayload(execution, nodeStatuses);
    const payload: PublicExecutionStatusPayload =
      viewAccess.mode === "publicReadOnly"
        ? redactExecutionStatusForPublicView(full)
        : full;

    recordStatusPollMetrics({
      executionId,
      durationMs: timer(),
      statusCode: 200,
      executionStatus: execution.status,
    });

    // Budget headers belong on the success path too, not just the denial: a
    // poller that can only learn its remaining budget from the response that
    // already rejected it has no way to slow down before hitting the wall.
    return applyRateLimitHeaders(NextResponse.json(payload), rateLimit, {
      pollIntervalHint: payload.pollIntervalHint,
    });
  } catch (error) {
    const { executionId } = await context.params;
    logSystemError(
      ErrorCategory.DATABASE,
      "Failed to get execution status",
      error,
      {
        endpoint: "/api/workflows/executions/[executionId]/status",
        operation: "get",
      }
    );
    recordStatusPollMetrics({
      executionId,
      durationMs: timer(),
      statusCode: 500,
    });

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to get execution status",
      },
      { status: 500 }
    );
  }
}
