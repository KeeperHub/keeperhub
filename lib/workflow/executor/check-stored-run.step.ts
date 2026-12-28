import "server-only";

import { and, eq, inArray, notExists, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  workflowExecutionLogs,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import {
  type ErrorCode,
  REAPED_NEVER_RAN_CODES,
} from "@/lib/errors/error-codes";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import {
  STARTABLE_RUN_STATUSES,
  type WorkflowExecutionStatus,
} from "@/lib/errors/execution-status";
import { recordExecutionErrorFinalized } from "@/lib/errors/finalize-error";
import { ErrorCategory, logSecurityEvent } from "@/lib/logging";
import { notSkipIfRunningWorkflow } from "@/lib/workflow/not-skip-if-running";

const MAX_LOGGED_ID_LENGTH = 64;
const LOOKUP_ATTEMPTS = 3;
const LOOKUP_RETRY_DELAY_MS = 200;
const NOT_STARTED_CODE: ErrorCode = "P-0001";

export type RunRefusalReason =
  | "missing_ids"
  | "unknown_execution"
  | "workflow_mismatch"
  | "organization_mismatch"
  | "creator_mismatch"
  | "not_startable";

export type StoredRunCheck =
  | { allowed: true }
  | { allowed: false; reason: RunRefusalReason };

type StoredRun = {
  workflowId: string;
  organizationId: string | null;
  createdBy: string;
  status: WorkflowExecutionStatus;
};

export type RunIds = {
  executionId?: string;
  workflowId?: string;
  organizationId?: string;
  createdBy?: string;
};

function isId(value: unknown): value is string {
  // Postgres refuses a zero byte in text with an error.
  return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

async function loadStoredRun(executionId: string): Promise<StoredRun | null> {
  const [row] = await db
    .select({
      workflowId: workflowExecutions.workflowId,
      status: workflowExecutions.status,
      executionOrganizationId: workflowExecutions.organizationId,
      workflowOrganizationId: workflows.organizationId,
      createdBy: workflows.userId,
    })
    .from(workflowExecutions)
    .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
    .where(eq(workflowExecutions.id, executionId))
    .limit(1);
  if (!row) {
    return null;
  }
  const { executionOrganizationId, workflowOrganizationId, ...run } = row;
  return {
    ...run,
    // Rows older than the column carry no organization of their own.
    organizationId: executionOrganizationId ?? workflowOrganizationId,
  };
}

/**
 * The executor and the runner call the step directly, where maxRetries does
 * nothing. A loop, not recursion: a helper that calls itself stays in the
 * workflow bundle and brings the database with it, which fails the build.
 */
async function loadStoredRunWithRetry(
  executionId: string
): Promise<StoredRun | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await loadStoredRun(executionId);
    } catch (error) {
      if (attempt >= LOOKUP_ATTEMPTS) {
        throw error;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, LOOKUP_RETRY_DELAY_MS)
      );
    }
  }
}

/** True while no step of the run has written a log, so nothing has been sent. */
function noStepLogged(executionId: string): SQL {
  return notExists(
    db
      .select({ id: workflowExecutionLogs.id })
      .from(workflowExecutionLogs)
      .where(eq(workflowExecutionLogs.executionId, executionId))
  );
}

/**
 * A run the reaper closed because it waited too long may still start late. Puts
 * it back to running, so it does not show an error while it works. Keeps the
 * start time, so the reaper can close it again until its first step completes;
 * the run goes on and its result replaces that.
 */
async function reopenReapedRun(executionId: string): Promise<boolean> {
  const reopened = await db
    .update(workflowExecutions)
    .set({
      status: "running",
      error: null,
      errorCategory: null,
      errorType: null,
      errorCode: null,
      completedAt: null,
      duration: null,
    })
    .where(
      and(
        eq(workflowExecutions.id, executionId),
        eq(workflowExecutions.status, "system_error"),
        inArray(workflowExecutions.errorCode, [...REAPED_NEVER_RAN_CODES]),
        noStepLogged(executionId),
        notSkipIfRunningWorkflow()
      )
    )
    .returning({ id: workflowExecutions.id });
  return reopened.length > 0;
}

async function canStart(executionId: string, run: StoredRun): Promise<boolean> {
  if (STARTABLE_RUN_STATUSES.includes(run.status)) {
    return true;
  }
  if (run.status !== "system_error") {
    return false;
  }
  if (await reopenReapedRun(executionId)) {
    return true;
  }
  // The same check, delivered twice, may have reopened it a moment ago.
  const current = await loadStoredRun(executionId);
  return current !== null && STARTABLE_RUN_STATUSES.includes(current.status);
}

function mismatchReason(
  ids: RunIds,
  stored: StoredRun
): RunRefusalReason | null {
  if (stored.workflowId !== ids.workflowId) {
    return "workflow_mismatch";
  }
  if (stored.organizationId !== (ids.organizationId ?? null)) {
    return "organization_mismatch";
  }
  // Steps trust the creator, for example to lift the emergency stop.
  if (ids.createdBy !== undefined && stored.createdBy !== ids.createdBy) {
    return "creator_mismatch";
  }
  return null;
}

async function refusalReason(
  executionId: string,
  ids: RunIds,
  stored: StoredRun | null
): Promise<RunRefusalReason | null> {
  if (!stored) {
    return "unknown_execution";
  }
  const mismatch = mismatchReason(ids, stored);
  if (mismatch) {
    return mismatch;
  }
  return (await canStart(executionId, stored)) ? null : "not_startable";
}

/** The ids come from the message, so their type and length are not trusted. */
function loggedId(value: unknown): string {
  return isId(value) ? value.slice(0, MAX_LOGGED_ID_LENGTH) : "none";
}

function reportRefusal(
  reason: RunRefusalReason,
  ids: RunIds,
  stored: StoredRun | null
): void {
  const fields = {
    reason,
    executionId: loggedId(ids.executionId),
    workflowId: loggedId(ids.workflowId),
    organizationId: loggedId(ids.organizationId),
    createdBy: loggedId(ids.createdBy),
    rowWorkflowId: stored?.workflowId ?? "none",
    rowOrganizationId: stored?.organizationId ?? "none",
    rowStatus: stored?.status ?? "none",
  };
  // A run cancelled just before it starts also lands here, so no alert for it.
  const sentry =
    reason === "not_startable"
      ? undefined
      : {
          level: "error" as const,
          tags: { security: "workflow_run_refused", reason },
          extra: fields,
          fingerprint: ["security.workflow_run_refused", reason],
        };
  logSecurityEvent("workflow_run_refused", fields, sentry);
}

/**
 * Checks a run against its stored execution row before any node runs.
 * A step, so the answer is recorded once and a resumed run does not ask again.
 */
export async function checkStoredRunStep(ids: RunIds): Promise<StoredRunCheck> {
  "use step";

  const { executionId, workflowId, organizationId } = ids;
  const complete =
    isId(executionId) &&
    isId(workflowId) &&
    (organizationId === undefined || isId(organizationId));
  const stored = complete ? await loadStoredRunWithRetry(executionId) : null;
  const reason = complete
    ? await refusalReason(executionId, ids, stored)
    : "missing_ids";
  if (!reason) {
    return { allowed: true };
  }
  reportRefusal(reason, ids, stored);
  return { allowed: false, reason };
}
checkStoredRunStep.maxRetries = 3;

/**
 * Closes the row of a run whose check could not be done, so it does not look
 * alive until the reaper finds it. The ids are unproven here: only a row of this
 * workflow that has not run a step is closed.
 */
export async function closeUncheckedRunStep(ids: RunIds): Promise<void> {
  "use step";

  const { executionId, workflowId } = ids;
  if (!(isId(executionId) && isId(workflowId))) {
    return;
  }
  const error = "The run could not be started: its record could not be read";
  const closed = await db
    .update(workflowExecutions)
    .set({
      status: "system_error",
      error,
      errorCategory: ErrorCategory.INFRASTRUCTURE,
      errorType: ExecutionErrorType.SYSTEM,
      errorCode: NOT_STARTED_CODE,
      completedAt: new Date(),
    })
    .where(
      and(
        eq(workflowExecutions.id, executionId),
        eq(workflowExecutions.workflowId, workflowId),
        inArray(workflowExecutions.status, [...STARTABLE_RUN_STATUSES]),
        noStepLogged(executionId)
      )
    )
    .returning({ id: workflowExecutions.id });
  if (closed.length > 0) {
    await recordExecutionErrorFinalized({
      workflowId,
      errorMessage: error,
      persistedStatus: "system_error",
      errorCategory: ErrorCategory.INFRASTRUCTURE,
    });
  }
}
closeUncheckedRunStep.maxRetries = 3;
