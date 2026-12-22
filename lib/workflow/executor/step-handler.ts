/**
 * Step Handler - Logging utilities for workflow builder UI
 * These functions are called FROM INSIDE steps (within "use step" context)
 * Uses direct database calls for security (no HTTP endpoint)
 */
import "server-only";

import type { StepSigningWallet } from "@/lib/db/schema";
import type { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { checkActionPlanGate } from "@/lib/features/plan-gate";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { withPluginMetrics } from "@/lib/metrics/instrumentation/plugin";
import { recordStepMetrics } from "@/lib/metrics/instrumentation/workflow";
import { takeStepWallet } from "@/lib/org-wallets/step-wallet-record";
import {
  readRpcAttribution,
  runWithRpcAttribution,
} from "@/lib/rpc/engine/step-attribution";
import { redactAllUrls, redactSecretUrls } from "@/lib/rpc/scrub-rpc-urls";
import {
  scrubSignedTransactions,
  scrubSignedTransactionsInPlace,
} from "@/lib/rpc/scrub-signed-transactions";
import { senderNotChosenFailure } from "@/lib/safe/sender-not-chosen";
import { toJsonSafe } from "@/lib/utils/json-safe";
import { redactSensitiveData } from "@/lib/utils/redact";
import type { TriggerBlock } from "@/lib/web3/next-block-limits";
import {
  runWithWorkflowErrorContext,
  type WorkflowErrorContext,
} from "@/lib/workflow/executor/error-context";
import {
  acquireStepClaim,
  releaseStepClaim,
  type StepClaimScope,
  stepClaimScope,
} from "@/lib/workflow/executor/step-claim";
import {
  recordRunOutcomeIfPresent,
  recordStepSuccess,
  recordTransactionHashIfPresent,
} from "@/lib/workflow/executor/step-success-tracker";
import {
  oversizeStepResult,
  storedOutputOverflow,
} from "@/lib/workflow/executor/stored-output-cap";
import { stepNeedsSender } from "@/lib/workflow/web3-connection";
import {
  incrementCompletedSteps,
  logStepCompleteDb,
  logStepStartDb,
  logWorkflowCompleteDb,
  updateCurrentStep,
} from "./logging";

export type StepContext = {
  executionId?: string;
  nodeId: string;
  nodeName: string;
  nodeType: string;
  triggerType?: string;
  iterationIndex?: number;
  forEachNodeId?: string;
  // Set inside a nested For Each body: how many loops enclose the step.
  loopDepth?: number;
  // Loop-back traversals admitted in the run when the step was dispatched; unset is 0.
  loopPass?: number;
  organizationId?: string;
  // Set by direct-execution routes that already reserved this execution's
  // native value against the daily cap (checkAndReserveExecution). Tells a
  // value-moving step wrapper not to reserve again, so /api/execute/node -
  // which dispatches the step wrappers, unlike the sibling routes that call the
  // cores directly - is charged once, not twice. The workflow executor never
  // sets it, so workflow-triggered steps still reserve via withStepValueCap.
  valueCapReserved?: boolean;
  // Identifiers attached to every workflow error log line
  orgSlug?: string;
  createdBy?: string;
  workflowId?: string;
  // Set on block-scheduler runs; read by next-block simulation.
  triggerBlock?: TriggerBlock;
};

/**
 * Build the async-local error context for a step. plugin_id is
 * derived from nodeType: plugin actions use "<plugin>/<action>" form, system
 * actions are bare names like "Condition" or "Database Query".
 */
function errorContextFromStep(
  ctx: StepContext,
  integrationId?: unknown
): WorkflowErrorContext {
  const slashIdx = ctx.nodeType.indexOf("/");
  const pluginId = slashIdx > 0 ? ctx.nodeType.slice(0, slashIdx) : undefined;
  return {
    workflow_id: ctx.workflowId,
    execution_id: ctx.executionId,
    org_id: ctx.organizationId,
    org_slug: ctx.orgSlug,
    owner_id: ctx.createdBy,
    plugin_id: pluginId,
    integration_id:
      typeof integrationId === "string" ? integrationId : undefined,
  };
}

/**
 * Base input type that all steps should extend
 * Adds optional _context for logging
 */
export type StepInput = {
  _context?: StepContext;
};

type LogInfo = {
  logId: string;
  startTime: number;
};

/**
 * User-facing error redaction for a step's error string. In web3 steps every
 * URL is an RPC provider endpoint, and provider identity (host included)
 * must not reach users. In other steps a URL may be user-owned (webhook
 * endpoints), so only provider/secret-looking URLs are dropped.
 */
function redactStepError(
  message: string,
  context: StepContext | undefined
): string {
  return context?.nodeType?.startsWith("web3/")
    ? redactAllUrls(message)
    : redactSecretUrls(message);
}

const KEPT_ON_FALLBACK = new Set(["success", "error", "code"]);

/**
 * Scrub every field of an error result before it is stored. If the in-place
 * sweep ran out of budget, scrub its JSON text instead, so a signed tx after
 * the first 50k entries is not stored either.
 */
function scrubErrorResult(result: Record<string, unknown>): void {
  if (scrubSignedTransactionsInPlace(result)) {
    return;
  }
  try {
    // The stored-output form: BigInt and circular values do not throw.
    const text = JSON.stringify(toJsonSafe(result));
    const scrubbed = scrubSignedTransactions(text);
    if (scrubbed === text) {
      return;
    }
    const parsed = JSON.parse(scrubbed) as Record<string, unknown>;
    for (const key of Object.keys(result)) {
      Reflect.deleteProperty(result, key);
    }
    Object.assign(result, parsed);
  } catch {
    // A throwing getter or Proxy: keep only the error fields.
    for (const key of Object.keys(result)) {
      if (!KEPT_ON_FALLBACK.has(key)) {
        Reflect.deleteProperty(result, key);
      }
    }
  }
}

/** Write a redacted field and read it back: false when the write did not take (frozen, sloppy mode, a trap). */
function setRedacted(
  target: Error,
  field: "message" | "stack",
  text: string
): boolean {
  try {
    target[field] = text;
    return target[field] === text;
  } catch {
    return false;
  }
}

/** A thrown value's text for a replacement Error, scrubbed like a stored result. */
function thrownText(thrown: unknown): string {
  try {
    return JSON.stringify(toJsonSafe(thrown)) ?? String(thrown);
  } catch {
    return "The step threw a value that could not be read";
  }
}

/**
 * Redact a thrown value in place (a string is returned redacted). A value
 * that cannot be fully redacted in place (a frozen message, stack or nested
 * field) is replaced by a new Error carrying the redacted text.
 */
function redactThrown(
  thrown: unknown,
  context: StepContext | undefined
): unknown {
  if (typeof thrown === "string") {
    return redactStepError(thrown, context);
  }
  if (thrown instanceof Error) {
    const message = redactStepError(thrown.message, context);
    const stack =
      thrown.stack === undefined
        ? undefined
        : redactStepError(thrown.stack, context);
    const kept =
      setRedacted(thrown, "message", message) &&
      (stack === undefined || setRedacted(thrown, "stack", stack));
    // Its writable fields are scrubbed either way, as a caller may hold the original.
    const fieldsScrubbed = scrubSignedTransactionsInPlace(thrown);
    if (!(kept && fieldsScrubbed)) {
      const replacement = new Error(message);
      replacement.name = thrown.name;
      if (stack !== undefined) {
        replacement.stack = stack;
      }
      return replacement;
    }
    return thrown;
  }
  // A thrown plain object (or ethers-style fields) can hold the signed bytes of a refused send.
  if (!scrubSignedTransactionsInPlace(thrown)) {
    return new Error(redactStepError(thrownText(thrown), context));
  }
  return thrown;
}

/**
 * Every identity the step carries for its action: `_actionType` is set by the
 * executor and the direct-execution route, `nodeType` by the step context.
 */
function stepActionTypes(
  loggedInput: unknown,
  context: StepContext | undefined
): (string | undefined)[] {
  const actionType = (loggedInput as Record<string, unknown> | null)
    ?._actionType;
  return [
    typeof actionType === "string" ? actionType : undefined,
    context?.nodeType,
  ];
}

// The executor passes the action as `_actionType` beside the spread config.
function waitsForSender(loggedInput: unknown): boolean {
  const input = loggedInput as Record<string, unknown> | null;
  return stepNeedsSender(
    input && { ...input, actionType: input._actionType ?? input.actionType }
  );
}

/**
 * Log the start of a step execution
 */
async function logStepStart(
  context: StepContext | undefined,
  input: unknown
): Promise<LogInfo> {
  if (!context?.executionId) {
    return { logId: "", startTime: Date.now() };
  }

  try {
    const redactedInput = redactSensitiveData(input);

    const result = await logStepStartDb({
      executionId: context.executionId,
      nodeId: context.nodeId,
      nodeName: context.nodeName,
      nodeType: context.nodeType,
      input: redactedInput,
      iterationIndex: context.iterationIndex,
      forEachNodeId: context.forEachNodeId,
    });

    return result;
  } catch (error) {
    logSystemError(
      ErrorCategory.WORKFLOW_ENGINE,
      "[stepHandler] Failed to log start",
      error
    );
    return { logId: "", startTime: Date.now() };
  }
}

/**
 * Log the completion of a step execution.
 *
 * Writes `output` (redacted) for observability/UI display and `outputRaw`
 * (unredacted) as the executor's authoritative source-of-truth for
 * cross-process resume. See output_raw column comment in schema.ts.
 */
async function logStepComplete(
  logInfo: LogInfo,
  status: "success" | "error",
  output?: unknown,
  error?: string,
  executionId?: string,
  signingWallet?: StepSigningWallet | null
): Promise<void> {
  if (!logInfo.logId) {
    return;
  }

  try {
    const redactedOutput = redactSensitiveData(output);

    await logStepCompleteDb({
      logId: logInfo.logId,
      startTime: logInfo.startTime,
      status,
      output: redactedOutput,
      outputRaw: output,
      error,
      executionId,
      signingWallet,
      rpc: readRpcAttribution(),
    });
  } catch (err) {
    logSystemError(
      ErrorCategory.WORKFLOW_ENGINE,
      "[stepHandler] Failed to log completion",
      err
    );
  }
}

/**
 * Strip _context from input for logging (we don't want to log internal metadata)
 */
function stripContext<T extends StepInput>(input: T): Omit<T, "_context"> {
  const { _context, ...rest } = input;
  return rest as Omit<T, "_context">;
}

/**
 * Log workflow execution completion
 * Call this from within a step context to update the overall workflow status
 */
export async function logWorkflowComplete(options: {
  executionId: string;
  status: "success" | "error";
  output?: unknown;
  error?: string;
  errorClass?: ExecutionErrorType;
  startTime: number;
}): Promise<void> {
  try {
    const redactedOutput = redactSensitiveData(options.output);

    await logWorkflowCompleteDb({
      executionId: options.executionId,
      status: options.status,
      output: redactedOutput,
      error: options.error,
      errorClass: options.errorClass,
      startTime: options.startTime,
    });
  } catch (err) {
    logSystemError(
      ErrorCategory.WORKFLOW_ENGINE,
      "[stepHandler] Failed to log workflow completion",
      err
    );
  }
}

/**
 * Extended context that includes workflow completion info
 */
export type StepContextWithWorkflow = StepContext & {
  _workflowComplete?: {
    status: "success" | "error";
    output?: unknown;
    error?: string;
    startTime: number;
  };
};

/**
 * Extended input type for steps that may handle workflow completion
 */
export type StepInputWithWorkflow = {
  _context?: StepContextWithWorkflow;
};

/**
 * Wrap step logic with logging
 * Call this from inside your step function (within "use step" context)
 * If _context._workflowComplete is set, also logs workflow completion
 *
 * @example
 * export async function myStep(input: MyInput & StepInput) {
 *   "use step";
 *   return withStepLogging(input, async () => {
 *     // your step logic here
 *     return { success: true, data: ... };
 *   });
 * }
 */
export function withStepLogging<TInput extends StepInput, TOutput>(
  input: TInput,
  stepLogic: () => Promise<TOutput>
): Promise<TOutput> {
  // Extract context and log input without _context
  const context = input._context as StepContextWithWorkflow | undefined;
  const loggedInput = stripContext(input);

  // The step gets its own RPC collector, read back when its log row completes.
  const run = (): Promise<TOutput> =>
    runWithRpcAttribution(() =>
      withStepLoggingInner(loggedInput, context, stepLogic)
    );

  // Enter ALS scope so any logUserError/logSystemError inside the plugin
  // step automatically picks up org/owner/workflow/plugin labels.
  if (context) {
    const integrationId = (input as Record<string, unknown>).integrationId;
    return runWithWorkflowErrorContext(
      errorContextFromStep(context, integrationId),
      run
    );
  }
  return run();
}

/**
 * Standard plugin-step epilogue: withPluginMetrics wrapping withStepLogging
 * wrapping the handler, with executionId read from the logged input's
 * _context. Steps whose handler takes arguments other than the logged input
 * pass a closure.
 *
 * @example
 * export async function myActionStep(input: MyActionInput) {
 *   "use step";
 *   return runPluginStep(
 *     { pluginName: "my-plugin", actionName: "my-action" },
 *     input,
 *     stepHandler
 *   );
 * }
 */
export function runPluginStep<TInput extends StepInput, TOutput>(
  options: { pluginName: string; actionName: string },
  input: TInput,
  stepLogic: (input: TInput) => Promise<TOutput>
): Promise<TOutput> {
  return withPluginMetrics(
    {
      pluginName: options.pluginName,
      actionName: options.actionName,
      executionId: input._context?.executionId,
    },
    () => withStepLogging(input, () => stepLogic(input))
  );
}

async function withStepLoggingInner<TInput extends StepInput, TOutput>(
  loggedInput: Omit<TInput, "_context">,
  context: StepContextWithWorkflow | undefined,
  stepLogic: () => Promise<TOutput>
): Promise<TOutput> {
  // Every replica that picks up a step replays the whole workflow body to
  // reach it, so this function is entered many times per step per run. Claim
  // the step before doing anything observable: without it, two replays that
  // arrive before either has finished both log a row and both run the step.
  // stepClaimScope returns undefined for the steps that must stay unguarded.
  const claim = context ? stepClaimScope(context) : undefined;
  // Set only when this caller actually holds the claim. A caller that ran
  // without one must not release, or it frees the live owner's claim and lets
  // a third replay onto the same step.
  let ownedClaim: StepClaimScope | undefined;
  if (claim && context) {
    const decision = await acquireStepClaim(claim);
    if (decision.outcome === "run" && decision.owns) {
      ownedClaim = claim;
    }
    if (decision.outcome === "reuse") {
      // The winner's row already carries this step; writing another would be
      // the duplicate being removed. The tracker still has to learn about it:
      // resolveSuccessFacts only reads hashes from the logs when the
      // tracker is entirely empty, so a pod that ran one web3 write and
      // reused another would otherwise drop the reused hash from the run's
      // transactionHashes and from receipt verification.
      const reused = decision.output as TOutput;
      recordStepSuccess(claim.executionId, claim.nodeId, reused);
      recordTransactionHashIfPresent(context, reused);
      recordRunOutcomeIfPresent(context, reused);
      return reused;
    }
  }

  // Update progress: mark this step as currently running
  if (context?.executionId && context.nodeId) {
    try {
      await updateCurrentStep({
        executionId: context.executionId,
        currentNodeId: context.nodeId,
        currentNodeName: context.nodeName,
      });
    } catch (err) {
      logSystemError(
        ErrorCategory.WORKFLOW_ENGINE,
        "[stepHandler] Failed to update current step",
        err
      );
    }
  }

  const logInfo = await logStepStart(context, loggedInput);
  // Kept outside the try, so an error thrown after the step ran still records it.
  let signingWallet: StepSigningWallet | null = null;

  try {
    // A step that reads its sender and has none never runs.
    const senderBlock = waitsForSender(loggedInput)
      ? senderNotChosenFailure()
      : null;
    // Plan gate at the layer every dispatched step passes through, so a gated
    // action cannot run for an unpaid org via a route that skipped its guard.
    const planBlock =
      senderBlock ??
      (await checkActionPlanGate(
        stepActionTypes(loggedInput, context),
        context?.organizationId
      ));
    const produced: TOutput = planBlock
      ? (planBlock as unknown as TOutput)
      : await stepLogic();
    // The wallet the step signed with, when it signs.
    signingWallet = takeStepWallet(context);

    // A result larger than the stored-output limit fails here, before it is
    // persisted, handed back to the executor or read by a later step. Storing
    // it truncated instead would let a resume feed the marker downstream as
    // if it were the step's data.
    const overflow = storedOutputOverflow(produced);
    let result: TOutput =
      overflow === null
        ? produced
        : (oversizeStepResult(overflow) as unknown as TOutput);

    // Check if result indicates an error
    const isErrorResult =
      result &&
      typeof result === "object" &&
      "success" in result &&
      (result as { success: boolean }).success === false;

    if (isErrorResult && !Object.isExtensible(result)) {
      // A frozen or sealed result cannot be redacted in place (sloppy mode ignores the writes): store a copy.
      result = { ...result };
    }
    if (isErrorResult) {
      const errorResult = result as {
        success: false;
        error?: string;
        code?: string;
      };
      // Mutate in place: errorResult aliases result, so the redacted string
      // is what gets persisted (output/outputRaw), returned to the executor,
      // and threaded into the run-level error.
      if (errorResult.error) {
        const redacted = redactStepError(errorResult.error, context);
        try {
          errorResult.error = redacted;
        } catch {
          // Strict mode throws on a non-writable field; sloppy mode ignores it: both handled below.
        }
        if (errorResult.error !== redacted) {
          // A non-writable `error` field: store a copy that carries the redacted text.
          result = { ...result, error: redacted };
        }
      }
      scrubErrorResult(result as Record<string, unknown>);
      const storedError = (result as { error?: string }).error;
      await logStepComplete(
        logInfo,
        "error",
        result,
        storedError || "Step execution failed",
        context?.executionId,
        signingWallet
      );

      // Hand the step back so a later attempt can run it. Keeping the claim
      // after a failure would make this failure final for the whole run.
      if (ownedClaim) {
        await releaseStepClaim(ownedClaim);
      }

      recordStepMetrics({
        executionId: context?.executionId,
        nodeId: context?.nodeId || "",
        nodeName: context?.nodeName || "",
        stepType: context?.nodeType || "unknown",
        durationMs: Date.now() - logInfo.startTime,
        success: false,
        error: storedError,
        code: errorResult.code,
      });
    } else {
      await logStepComplete(
        logInfo,
        "success",
        result,
        undefined,
        context?.executionId,
        signingWallet
      );

      if (context?.executionId && context.nodeId) {
        const iterationKey =
          typeof context.iterationIndex === "number" && context.forEachNodeId
            ? {
                forEachNodeId: context.forEachNodeId,
                iterationIndex: context.iterationIndex,
              }
            : undefined;
        recordStepSuccess(
          context.executionId,
          context.nodeId,
          result,
          iterationKey
        );
        recordTransactionHashIfPresent(context, result);
        recordRunOutcomeIfPresent(context, result);
      }

      recordStepMetrics({
        executionId: context?.executionId,
        nodeId: context?.nodeId || "",
        nodeName: context?.nodeName || "",
        stepType: context?.nodeType || "unknown",
        durationMs: Date.now() - logInfo.startTime,
        success: true,
      });
    }

    // Update progress: increment completed steps
    if (context?.executionId && context.nodeId) {
      try {
        await incrementCompletedSteps({
          executionId: context.executionId,
          nodeId: context.nodeId,
          nodeName: context.nodeName,
          success: !isErrorResult,
        });
      } catch (err) {
        logSystemError(
          ErrorCategory.WORKFLOW_ENGINE,
          "[stepHandler] Failed to increment completed steps",
          err
        );
      }
    }

    // If this step should also log workflow completion, do it now
    if (context?._workflowComplete && context.executionId) {
      await logWorkflowComplete({
        executionId: context.executionId,
        ...context._workflowComplete,
      });
    }

    return result;
  } catch (thrown) {
    // Redact before rethrow so the executor's fatal catch and every
    // downstream consumer of the thrown error see the clean text.
    const error = redactThrown(thrown, context);
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    await logStepComplete(
      logInfo,
      "error",
      undefined,
      errorMessage,
      context?.executionId,
      signingWallet ?? takeStepWallet(context)
    );

    if (ownedClaim) {
      await releaseStepClaim(ownedClaim);
    }

    recordStepMetrics({
      executionId: context?.executionId,
      nodeId: context?.nodeId || "",
      nodeName: context?.nodeName || "",
      stepType: context?.nodeType || "unknown",
      durationMs: Date.now() - logInfo.startTime,
      success: false,
      error: errorMessage,
    });

    // Update progress on error too
    if (context?.executionId && context.nodeId) {
      try {
        await incrementCompletedSteps({
          executionId: context.executionId,
          nodeId: context.nodeId,
          nodeName: context.nodeName,
          success: false,
        });
      } catch (err) {
        logSystemError(
          ErrorCategory.WORKFLOW_ENGINE,
          "[stepHandler] Failed to increment completed steps",
          err
        );
      }
    }

    throw error;
  }
}
