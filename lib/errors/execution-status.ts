import { ExecutionErrorType } from "@/lib/errors/execution-error-type";

/**
 * Execution status values that represent a failed run. `error` is a user-,
 * workflow-, or external-dependency-caused failure; `system_error` is a
 * platform/infrastructure failure (`error_type = "system"`): SQS/dispatch
 * problems, lost messages, reaped timeouts. Splitting them gives operators a
 * status they can see and filter on, separate from user-actionable errors.
 * External-dependency failures (`error_type = "external"`) map to plain `error`
 * because KeeperHub itself is healthy.
 *
 * Kept dependency-free so it is safe to import from client components and from
 * the executor/scheduler processes alike.
 */
export const ERROR_STATUSES = ["error", "system_error"] as const;

export type ErrorStatus = (typeof ERROR_STATUSES)[number];

/** Why a not landed run may still change: only a bundle that could not be checked can land later. */
export const NOT_LANDED_LATER =
  "A bundle that could not be checked can still land within about a day; then the run changes to Success (or, if one of its steps missed on more than one loop-back pass, stays Not landed and lists the transaction and its fee), or to Error if the call reverted.";

/** Which skipped runs count, for the Analytics Skipped tooltips and the digest email. */
export const SKIPPED_BILLING_TEXT =
  "Skipped runs do not count toward your plan's runs, except waiting runs and runs skipped because an earlier run's bundle (or public copy) was in flight.";

/** True when an execution status is one of the two failure statuses. */
export function isErrorStatus(status: string): status is ErrorStatus {
  return (ERROR_STATUSES as readonly string[]).includes(status);
}

/**
 * Every status a row in `workflow_executions` can carry. Declared here rather
 * than inline on the column so the API, the client and the executor all name
 * the same set, and so adding a status shows up as a type error everywhere it
 * has to be handled.
 *
 * `skipped` is a run refused before it started (over the plan's execution
 * limit, a gated action, or an unpaid pay-as-you-go charge), a Block trigger
 * dispatch skipped while a previous run was still live, or a run whose bundle
 * step found an earlier run's bundle in flight, or a bundle step waiting for
 * Not before, and sent nothing (its other steps still ran and may have sent
 * transactions). It is terminal and not a failure, so it belongs outside both
 * the error count and the success-rate denominator; the in-flight and waiting
 * kinds are billable.
 *
 * `not_landed` is a run that finished but where a transaction in it did not
 * land in a block (for example a bundle no builder picked). Terminal, billable,
 * and neither a success nor a failure: failure alerts step over it. A late
 * landing re-settles it to success (or error, if it reverted).
 */
export const WORKFLOW_EXECUTION_STATUSES = [
  "pending",
  "running",
  "unconfirmed",
  "success",
  "error",
  "skipped",
  "cancelled",
  "phantom",
  "system_error",
  "not_landed",
] as const;

export type WorkflowExecutionStatus =
  (typeof WORKFLOW_EXECUTION_STATUSES)[number];

/** Not finished yet. 'unconfirmed' is left out: its steps are done, only the receipt is pending. */
export const ACTIVE_RUN_STATUSES: readonly WorkflowExecutionStatus[] = [
  "phantom",
  "pending",
  "running",
];

/**
 * Status of a single node inside a run, as stored on
 * `workflow_execution_logs.status`. Deliberately narrower than
 * WorkflowExecutionStatus: a node is dispatched only once the run itself was
 * admitted, so no node ever carries a run-level outcome such as `skipped`.
 */
export const NODE_EXECUTION_STATUSES = [
  "pending",
  "running",
  "success",
  "error",
  "cancelled",
] as const;

export type NodeExecutionStatus = (typeof NODE_EXECUTION_STATUSES)[number];

/**
 * Every status a row in `direct_executions` can carry. A `const` object plus a
 * derived type, the same idiom as `ExecutionErrorType`, so call sites write
 * `DirectExecutionStatus.FAILED` rather than the raw string and a renamed or
 * added status is a type error everywhere it has to be handled.
 *
 * `UNCONFIRMED` is not final: a transaction was broadcast but the chain has
 * not yet said whether it landed, and the reconciler settles the row later.
 */
export const DirectExecutionStatus = {
  PENDING: "pending",
  RUNNING: "running",
  UNCONFIRMED: "unconfirmed",
  COMPLETED: "completed",
  FAILED: "failed",
} as const;

export type DirectExecutionStatus =
  (typeof DirectExecutionStatus)[keyof typeof DirectExecutionStatus];

export const DIRECT_EXECUTION_STATUSES: readonly DirectExecutionStatus[] =
  Object.values(DirectExecutionStatus);

/** Final direct-execution statuses: once written, a row never leaves them. */
export const DIRECT_EXECUTION_TERMINAL_STATUSES = [
  DirectExecutionStatus.COMPLETED,
  DirectExecutionStatus.FAILED,
] as const;

export type DirectExecutionTerminalStatus =
  (typeof DIRECT_EXECUTION_TERMINAL_STATUSES)[number];

export function isDirectExecutionTerminalStatus(
  status: DirectExecutionStatus
): status is DirectExecutionTerminalStatus {
  return (DIRECT_EXECUTION_TERMINAL_STATUSES as readonly string[]).includes(
    status
  );
}

/** Map an error_type to the execution status that should be persisted. */
export function statusForErrorType(
  errorType: ExecutionErrorType | null | undefined
): ErrorStatus {
  return errorType === ExecutionErrorType.SYSTEM ? "system_error" : "error";
}
