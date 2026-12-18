import { HttpStatus } from "@/lib/http-status";
import "server-only";

import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { enforceExecutionLimit } from "@/lib/billing/execution-guard";
import { db } from "@/lib/db";
import { enterApiExecuteErrorContext } from "@/lib/db/org-helpers";
import { integrations } from "@/lib/db/schema";
import { enforceWorkflowFeatures } from "@/lib/features/route-guard";
import {
  beginIdempotentFromRequest,
  dispositionForExecutionOutcome,
  PROCESSING_TTL_MS as IDEMPOTENCY_PROCESSING_TTL_MS,
  type IdempotencyOutcome,
  idempotencyEarlyResponse,
  recordIdempotentResponse,
  withIdempotencyHeartbeat,
} from "@/lib/idempotency";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { requireScope } from "@/lib/middleware/require-scope";
import { enforceDirectNodePolicy } from "@/lib/policy/direct-execution";
import { applyRateLimitHeaders } from "@/lib/rate-limit-headers";
import { runWithRpcAttribution } from "@/lib/rpc/engine/step-attribution";
import { getErrorMessage } from "@/lib/utils";
import { validateSendModeForSave } from "@/lib/workflow/validation/send-mode";
import type { ResolvedAction } from "../_lib/action-resolver";
import { resolveAction } from "../_lib/action-resolver";
import type { ApiKeyContext } from "../_lib/auth";
import { validateApiKey } from "../_lib/auth";
import { enforceDirectExecutionConcurrency } from "../_lib/concurrency-limit";
import {
  completeExecution,
  createExecution,
  failExecution,
  markRunning,
  redactInput,
  setRetryCount,
  withRejectedConfig,
} from "../_lib/execution-service";
import { checkRateLimit } from "../_lib/rate-limit";
// The cap reservation below resolves protocol actions through the registry,
// which is populated by this side-effect import (the catch-all protocol
// route does the same).
import "@/protocols";
import {
  hasPayableValue,
  resolvePayableEther,
} from "@/lib/execute/protocol-eth-value";
import { resolveProtocolMeta } from "@/plugins/protocol/steps/resolve-protocol-meta";
import { parseNodeNativeValueWei } from "../_lib/reserved-value";
import {
  capRetriesByDeclaration,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS as DEFAULT_RETRY_TIMEOUT_MS,
  effectiveMaxRetries,
  executeWithRetry,
  genericRetryOptions,
  type TransactionResult,
  transactionRetryOptions,
} from "../_lib/retry";
import { refuseSimulateBody, rejectSimulateQuery } from "../_lib/simulate-flag";
import { checkAndReserveExecution } from "../_lib/spending-cap";
import type { NodeExecuteRequest, RetryConfig } from "../_lib/types";
import { requireWallet } from "../_lib/wallet-check";

// The worst-case retry budget (timeoutMs x attempts) must not exceed the
// idempotency processing-lock TTL, so a single request cannot outlive its own
// reservation and have a reclaimer take the slot mid-flight.
const MAX_RETRY_BUDGET_MS = IDEMPOTENCY_PROCESSING_TTL_MS;

function validateRetryConfig(
  raw: unknown
): { valid: true; data: RetryConfig } | { valid: false; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { valid: false, error: "retry must be a JSON object" };
  }
  const r = raw as Record<string, unknown>;

  if (
    r.maxRetries !== undefined &&
    (typeof r.maxRetries !== "number" || r.maxRetries < 0 || r.maxRetries > 10)
  ) {
    return {
      valid: false,
      error: "retry.maxRetries must be a number between 0 and 10",
    };
  }
  if (
    r.timeoutMs !== undefined &&
    (typeof r.timeoutMs !== "number" ||
      r.timeoutMs < 1000 ||
      r.timeoutMs > 600_000)
  ) {
    return {
      valid: false,
      error: "retry.timeoutMs must be a number between 1000 and 600000",
    };
  }

  // Both defaults must match what resolveConfig will apply, or the budget is
  // measured against a run that never happens: an absent maxRetries executes
  // as DEFAULT_MAX_RETRIES, so defaulting it to 0 here admitted four times the
  // ceiling this check exists to enforce.
  const attempts =
    ((r.maxRetries as number | undefined) ?? DEFAULT_MAX_RETRIES) + 1;
  const perAttempt =
    (r.timeoutMs as number | undefined) ?? DEFAULT_RETRY_TIMEOUT_MS;
  if (attempts * perAttempt > MAX_RETRY_BUDGET_MS) {
    // State the effective attempt count, and say where it came from when the
    // caller did not set it - otherwise the arithmetic reads as
    // self-contradicting to someone who sent no maxRetries.
    //
    // Naming maxRetries: 0 matters more than the arithmetic. The apparent
    // remedy is to lower timeoutMs, and that is the one change that can turn
    // a slow web3 write into several: withTimeout races a setTimeout rather
    // than cancelling, so a timed-out attempt keeps running and can still
    // broadcast while the next attempt signs at the next nonce.
    const defaulted =
      r.maxRetries === undefined
        ? ` (maxRetries defaults to ${DEFAULT_MAX_RETRIES})`
        : "";
    return {
      valid: false,
      error:
        `retry budget exceeded: timeoutMs ${perAttempt} x ${attempts} attempts${defaulted} = ${attempts * perAttempt}ms, limit ${MAX_RETRY_BUDGET_MS}ms. ` +
        "Use maxRetries: 0 to keep one long attempt.",
    };
  }

  return {
    valid: true,
    data: {
      maxRetries: r.maxRetries as number | undefined,
      timeoutMs: r.timeoutMs as number | undefined,
    },
  };
}

function validateRequest(
  body: unknown
): { valid: true; data: NodeExecuteRequest } | { valid: false; error: string } {
  if (!body || typeof body !== "object") {
    return { valid: false, error: "Request body must be a JSON object" };
  }

  const req = body as Record<string, unknown>;

  if (typeof req.actionType !== "string" || req.actionType.trim() === "") {
    return { valid: false, error: "actionType is required" };
  }

  if (
    !req.config ||
    typeof req.config !== "object" ||
    Array.isArray(req.config)
  ) {
    return { valid: false, error: "config must be a JSON object" };
  }

  if (
    req.integrationId !== undefined &&
    typeof req.integrationId !== "string"
  ) {
    return { valid: false, error: "integrationId must be a string" };
  }

  if (req.network !== undefined && typeof req.network !== "string") {
    return { valid: false, error: "network must be a string" };
  }

  let retry: RetryConfig | undefined;
  if (req.retry !== undefined) {
    const retryResult = validateRetryConfig(req.retry);
    if (!retryResult.valid) {
      return retryResult;
    }
    retry = retryResult.data;
  }

  return {
    valid: true,
    data: {
      actionType: req.actionType as string,
      config: req.config as Record<string, unknown>,
      integrationId: req.integrationId as string | undefined,
      network: req.network as string | undefined,
      retry,
    },
  };
}

async function verifyIntegrationOwnership(
  integrationId: string,
  organizationId: string
): Promise<boolean> {
  const result = await db
    .select({ id: integrations.id })
    .from(integrations)
    .where(
      and(
        eq(integrations.id, integrationId),
        eq(integrations.organizationId, organizationId)
      )
    )
    .limit(1);

  return result.length > 0;
}

function isTransactionResult(output: unknown): output is {
  transactionHash: string;
  gasUsed: string;
  gasUsedUnits?: string;
  effectiveGasPrice?: string;
  chainId?: number;
} {
  if (!output || typeof output !== "object") {
    return false;
  }
  const obj = output as Record<string, unknown>;
  return (
    typeof obj.transactionHash === "string" && typeof obj.gasUsed === "string"
  );
}

/**
 * A step function, with the retry ceiling a step may declare on itself.
 *
 * `maxRetries` is optional because most steps do not set it; when a step does,
 * it is an upper bound the caller cannot raise (see capRetriesByDeclaration).
 */
// biome-ignore lint/suspicious/noExplicitAny: Step functions have varying signatures
type StepFn = ((input: any) => Promise<unknown>) & { maxRetries?: number };

/**
 * What the route has to answer with, whether the step succeeded or not.
 *
 * `maxRetriesApplied` is the budget in force for THIS request: the caller's
 * `retry.maxRetries`, defaulted by `resolveConfig` and capped by the step's own
 * declaration. It is absent when the request sent no `retry` config at all, since
 * then no retries were applied and there is no budget to report - which is why it
 * does not read as "the retry ceiling this step declares": a step declaring 0
 * against a request that sent no retry reports nothing here, and the declaration
 * is read only to cap what the caller asked for.
 */
type InvokeResult =
  | {
      ok: true;
      result: unknown;
      retryCount: number;
      maxRetriesApplied?: number;
    }
  | {
      ok: false;
      error: string;
      retryCount: number;
      maxRetriesApplied?: number;
    };

function unwrapRetryResult<T>(
  retryResult: Awaited<ReturnType<typeof executeWithRetry<T>>>,
  maxRetriesApplied: number
): InvokeResult {
  if (
    retryResult.outcome === "timeout" ||
    retryResult.outcome === "exhausted"
  ) {
    return {
      ok: false,
      error: retryResult.error,
      retryCount: retryResult.retryCount,
      maxRetriesApplied,
    };
  }
  return {
    ok: true,
    result: retryResult.result,
    retryCount: retryResult.retryCount,
    maxRetriesApplied,
  };
}

async function invokeStep(
  stepFn: StepFn,
  stepInput: Record<string, unknown>,
  retry: RetryConfig | undefined,
  isWeb3: boolean
): Promise<InvokeResult> {
  // The step's own declaration caps what the caller may ask for. A step that
  // declares it must never be retried runs once, whatever the request asked for,
  // which is what makes the declaration worth setting on a step that spends
  // money: the retryable-looking failures such a step can produce (a reset after
  // the server settled the payment) are otherwise retried and charged twice.
  const effectiveRetry = capRetriesByDeclaration(retry, stepFn.maxRetries);
  if (effectiveRetry) {
    // The budget the caller is actually held to, reported back so a request whose
    // retries the step's declaration nullified is not indistinguishable from one
    // that never asked to retry. The number is 0 for a step that declares
    // `maxRetries = 0`, and it is the caller's own when the declaration is absent
    // or higher.
    const maxRetriesApplied = effectiveMaxRetries(effectiveRetry);
    if (isWeb3) {
      const retryResult = await executeWithRetry<TransactionResult>(
        async () => (await stepFn(stepInput)) as TransactionResult,
        effectiveRetry,
        transactionRetryOptions
      );
      return unwrapRetryResult(retryResult, maxRetriesApplied);
    }
    const retryResult = await executeWithRetry<unknown>(
      async () => stepFn(stepInput),
      effectiveRetry,
      genericRetryOptions
    );
    return unwrapRetryResult(retryResult, maxRetriesApplied);
  }
  const result = await stepFn(stepInput);
  return { ok: true, result, retryCount: 0 };
}

async function handleResult(
  executionId: string,
  result: unknown,
  retryCount: number,
  maxRetriesApplied: number | undefined,
  idem: IdempotencyOutcome | null
): Promise<NextResponse> {
  const output = result as Record<string, unknown> | undefined;
  const success =
    output && typeof output === "object" && "success" in output
      ? (output.success as boolean)
      : true;

  if (!success) {
    const errorMsg =
      output && "error" in output ? String(output.error) : "Execution failed";
    // A failure that already reached the chain carries its hash, so the
    // execution records which transaction failed and what the chain said about
    // it. failExecution decides from that receipt whether this is terminal or
    // a broadcast that may still land, and its verdict is authoritative for
    // the status this reports, in place of the hardcoded "failed" it replaces.
    // The transport code stays UNPROCESSABLE_ENTITY either way, grouping an
    // unconfirmed transaction with a failed one exactly as the verified-success
    // branch below already does.
    const transactionHash =
      output && typeof output.transactionHash === "string"
        ? output.transactionHash
        : undefined;
    const chainId =
      output && typeof output.chainId === "number" ? output.chainId : undefined;
    const broadcastAttempted =
      output && typeof output.broadcastAttempted === "boolean"
        ? output.broadcastAttempted
        : undefined;
    const settled = await failExecution(executionId, errorMsg, {
      transactionHash,
      chainId,
      broadcastAttempted,
    });
    // A hash is only adjudicable together with its numeric chain id. Without
    // that pair, failExecution cannot verify a receipt and this arbitrary node
    // may already have produced a side effect, so the idempotency key stays
    // held. broadcastAttempted is still forwarded above so a hashless attempted
    // chain send fails closed as unconfirmed. The reconciler requires a hash,
    // so this shape is intentionally held rather than described as reconcilable.
    const disposition =
      transactionHash && chainId !== undefined
        ? dispositionForExecutionOutcome(settled.status, { transactionHash })
        : "failed";
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          executionId,
          status: settled.status,
          error: errorMsg,
          ...(transactionHash ? { transactionHash } : {}),
          ...(retryCount > 0 ? { retryCount } : {}),
          ...(maxRetriesApplied === undefined ? {} : { maxRetriesApplied }),
        },
        { status: HttpStatus.UNPROCESSABLE_ENTITY }
      ),
      disposition
    );
  }

  const completeParams: Parameters<typeof completeExecution>[1] = {
    output: output ?? {},
  };

  if (isTransactionResult(output)) {
    completeParams.transactionHash = output.transactionHash;
    completeParams.gasUsedWei = output.gasUsed;
    completeParams.gasPriceWei = output.effectiveGasPrice;
    completeParams.chainId = output.chainId;
  }

  // KEEP-966: completeExecution independently re-verifies transactionHash
  // against the chain when present -- regardless of whether this step's
  // return value carried a literal `success` key at all (the earlier default
  // in this function treats an absent field as success). Its returned
  // outcome, not that default, is authoritative for the response.
  const outcome = await completeExecution(executionId, completeParams);

  // Anything other than a verified success is reported as such. `unconfirmed`
  // is grouped here rather than with the success response because the
  // transaction is on chain but unverified; reporting it as completed would
  // assert an outcome we do not have. It is non-terminal, so the caller polls
  // the status endpoint and the reconciler settles the row.
  if (outcome.status !== "completed") {
    // Mirror the failure branch above: only a hash+chain pair could have been
    // independently verified by completeExecution. A hash without a numeric
    // chain id is evidence of a possible send, not evidence of a conclusive
    // failure, so keep the key held.
    const disposition =
      completeParams.transactionHash && completeParams.chainId !== undefined
        ? dispositionForExecutionOutcome(outcome.status, {
            transactionHash: completeParams.transactionHash,
          })
        : "failed";
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          executionId,
          status: outcome.status,
          error: outcome.error ?? "On-chain verification failed",
          ...(retryCount > 0 ? { retryCount } : {}),
          ...(maxRetriesApplied === undefined ? {} : { maxRetriesApplied }),
        },
        { status: HttpStatus.UNPROCESSABLE_ENTITY }
      ),
      disposition
    );
  }

  return recordIdempotentResponse(
    idem,
    NextResponse.json(
      {
        executionId,
        status: "completed",
        result: output,
        ...(retryCount > 0 ? { retryCount } : {}),
        ...(maxRetriesApplied === undefined ? {} : { maxRetriesApplied }),
      },
      {
        status: isTransactionResult(output)
          ? HttpStatus.ACCEPTED
          : HttpStatus.OK,
      }
    ),
    "success"
  );
}

// Caller-supplied config keys the route must own, not the caller. `network`
// and `integrationId` are resolved and gated by the route itself; `_context`
// and `_actionType` are injected server-side from the resolved action.
// `_protocolMeta` is a builder-persisted snapshot of the same thing: a
// caller-supplied one is already inert at execution because a derivable
// `_actionType` always wins in resolveProtocolMeta, but leaving it in the
// config would put it in the audit input at the top level, beside fields that
// did take effect. `web3Connection` selects the signer mode in
// resolveSignerForNode (lib/safe/signer-resolver.ts): a direct-execution
// caller must NOT be able to set web3Connection='eoa' to short-circuit to the
// org's Turnkey EOA and bypass the org Safe's Zodiac Roles policy on
// org-custodied writes. With it absent, resolveSignerForNode falls back to the
// "default" branch (resolveSignerMode org-policy path), honouring the Safe +
// active Role. The sibling execute routes never forward web3Connection either,
// so this keeps /api/execute/node no weaker. Stripping them all in one place
// keeps the step input and the persisted audit input in lockstep.
/**
 * The config the cap reservation should read for a step, with a protocol
 * write's payable value already converted the way protocolWriteStep will
 * convert it. Every other step gets its config back untouched.
 */
function protocolReservationConfig(
  stepFunction: string,
  resolvedActionType: string,
  network: string | undefined,
  config: Record<string, unknown>
): Promise<
  { ok: true; config: Record<string, unknown> } | { ok: false; error: string }
> {
  if (stepFunction !== "protocolWriteStep") {
    return Promise.resolve({ ok: true, config });
  }
  // Resolved from exactly what the step will receive: executeNode strips
  // _actionType, _protocolMeta and network from the caller's config
  // (stripReservedConfig) and hands the step the route's resolved action id
  // and effective network instead. Reading the caller's config keys here
  // would let a config that names a different action than the request steer
  // the reservation: a wei-typed action's transform applied to an
  // ether-typed action's value reserves 10^18 times less than the step
  // broadcasts, and the step skips its own charge.
  const meta = resolveProtocolMeta({
    _actionType: resolvedActionType,
    network,
  });
  if (!meta) {
    // The same rule as the step's own refusal (#2322): a non-empty string
    // value with no resolvable action is refused; anything else is left
    // for the step to handle as it always has.
    return Promise.resolve(
      hasPayableValue(config)
        ? {
            ok: false,
            error: `Refusing to reserve a payable value: "${resolvedActionType}" does not resolve to a registered protocol action, so whether the value needs a unit conversion cannot be determined.`,
          }
        : { ok: true, config }
    );
  }
  // Pick the value source the action declares (the OFT send's nativeFee,
  // every other action's ethValue) before converting it; a separate
  // ethValue that disagrees with that source is refused here, before any
  // reservation, so the cap and the broadcast cannot disagree either.
  const payableValue = resolvePayableEther(config, meta);
  if (!payableValue.ok) {
    return Promise.resolve({ ok: false, error: payableValue.error });
  }
  return Promise.resolve({
    ok: true,
    config: { ...config, ethValue: payableValue.value },
  });
}

function stripReservedConfig(
  config: Record<string, unknown>
): Record<string, unknown> {
  const {
    network: _ignoredNetwork,
    integrationId: _ignoredIntegrationId,
    web3Connection: _ignoredWeb3Connection,
    _context: _ignoredContext,
    _actionType: _ignoredActionType,
    _protocolMeta: _ignoredProtocolMeta,
    ...rest
  } = config;
  return rest;
}

// Reserved keys the route rejects outright rather than resolving. Each is kept
// out of the audit input's top level and preserved under `_rejectedConfig`, so
// a smuggled value stays visible to a reader without being mistaken for one
// that took effect.
const REJECTED_AUDIT_KEYS = [
  "web3Connection",
  "_actionType",
  "_protocolMeta",
] as const;

async function executeNode(
  data: NodeExecuteRequest,
  resolved: ResolvedAction,
  apiKeyCtx: ApiKeyContext,
  idem: IdempotencyOutcome | null,
  preCreatedExecutionId?: string,
  resolvedRefs?: { network?: string; integrationId?: string }
): Promise<NextResponse> {
  const { config, retry } = data;
  const network = resolvedRefs?.network;
  const integrationId = resolvedRefs?.integrationId;

  const safeConfig = stripReservedConfig(config);

  // A read never reaches a signer, so this is the only place policy can see
  // one that arrived through the direct API rather than a workflow.
  const policyRefusal = await enforceDirectNodePolicy({
    organizationId: apiKeyCtx.organizationId,
    apiKeyId: apiKeyCtx.apiKeyId,
    actionType: resolved.actionType,
    config: { ...safeConfig, ...(network ? { network } : {}) },
  });
  if (policyRefusal) {
    return policyRefusal;
  }

  let executionId: string;
  if (preCreatedExecutionId) {
    executionId = preCreatedExecutionId;
  } else {
    const redactedInput = redactInput(
      withRejectedConfig(
        { actionType: data.actionType, ...safeConfig },
        config,
        REJECTED_AUDIT_KEYS
      )
    );
    const created = await createExecution({
      organizationId: apiKeyCtx.organizationId,
      apiKeyId: apiKeyCtx.apiKeyId,
      type: resolved.actionType,
      network,
      input: redactedInput,
    });
    executionId = created.executionId;
  }

  await markRunning(executionId);

  const stepInput = {
    ...safeConfig,
    ...(integrationId ? { integrationId } : {}),
    ...(network ? { network } : {}),
    // The request's action type is the node's identity, and the protocol
    // steps only apply the chain-scoped L2 slug aliases on the `_actionType`
    // branch of resolveProtocolMeta. Without it a caller that carries a
    // `_protocolMeta` snapshot in its config (the builder persists one) is
    // resolved from that stale snapshot instead, and an aliased slug fails on
    // the L2 here while the same call succeeds through the workflow executor.
    // Forwarding it also makes `_actionType` authoritative over any
    // caller-supplied `_protocolMeta`, which is the precedence
    // resolveProtocolMeta documents and every other caller already gets.
    //
    // `resolved.actionType`, not the request string: resolveAction accepts a
    // legacy id or an exact label ("Sky: Vault Share Balance") and hands back
    // the canonical `<protocol>/<slug>` id. The raw string derives nothing in
    // resolveProtocolMeta, so a label-form call would run the right step and
    // then fall through to the caller's `_protocolMeta` anyway. It is also
    // what createExecution records as the execution's type.
    _actionType: resolved.actionType,
    _context: {
      executionId,
      nodeId: executionId,
      nodeName: resolved.label,
      nodeType: "action",
      organizationId: apiKeyCtx.organizationId,
      // A pre-created execution id means the caller already reserved this
      // execution's value against the cap (checkAndReserveExecution, in the
      // networked branch below). Flag it so a value-moving step wrapper does
      // not reserve a second time and double-charge the cap.
      valueCapReserved: Boolean(preCreatedExecutionId),
    },
  };

  try {
    const module = await resolved.importer.importer();
    const stepFn = module[resolved.importer.stepFunction] as StepFn | undefined;

    if (typeof stepFn !== "function") {
      await failExecution(
        executionId,
        `Step function not found: ${resolved.importer.stepFunction}`
      );
      // Never reached the step: release for a clean retry.
      return recordIdempotentResponse(
        idem,
        NextResponse.json(
          { error: "Internal error: step function not found" },
          { status: HttpStatus.INTERNAL_SERVER_ERROR }
        ),
        "release"
      );
    }

    const invokeResult = await withIdempotencyHeartbeat(idem, () =>
      invokeStep(stepFn, stepInput, retry, Boolean(network))
    );

    if (invokeResult.retryCount > 0) {
      await setRetryCount(executionId, invokeResult.retryCount);
    }

    if (!invokeResult.ok) {
      await failExecution(executionId, invokeResult.error);
      // Deliberately NOT dispositionForExecutionOutcome: there is no hash to
      // adjudicate here, so failExecution would answer "failed" from the mere
      // absence of one and the key would be released. The step ran and may
      // have broadcast, which is the unknown case -- hold the key.
      return recordIdempotentResponse(
        idem,
        NextResponse.json(
          {
            executionId,
            status: "failed",
            error: invokeResult.error,
            ...(invokeResult.retryCount > 0
              ? { retryCount: invokeResult.retryCount }
              : {}),
            ...(invokeResult.maxRetriesApplied === undefined
              ? {}
              : { maxRetriesApplied: invokeResult.maxRetriesApplied }),
          },
          { status: HttpStatus.UNPROCESSABLE_ENTITY }
        ),
        "failed"
      );
    }

    return await handleResult(
      executionId,
      invokeResult.result,
      invokeResult.retryCount,
      invokeResult.maxRetriesApplied,
      idem
    );
  } catch (err: unknown) {
    const errorMsg = getErrorMessage(err);
    await failExecution(executionId, errorMsg);
    // Also deliberately held: a throw can land between broadcast and hash
    // capture, so "no hash" here does not mean "nothing was sent".
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        { executionId, status: "failed", error: errorMsg },
        { status: HttpStatus.INTERNAL_SERVER_ERROR }
      ),
      "failed"
    );
  }
}

async function handlePost(request: Request): Promise<NextResponse> {
  const apiKeyCtx = await validateApiKey(request);
  if ("error" in apiKeyCtx) {
    return NextResponse.json(
      { error: apiKeyCtx.error },
      { status: apiKeyCtx.status }
    );
  }

  // #2004: ?simulate= is refused on every /api/execute/* route rather than
  // silently ignored.
  const simulateQuery = rejectSimulateQuery(request);
  if (simulateQuery) {
    return simulateQuery;
  }

  const scopeError = requireScope(apiKeyCtx.scope, SCOPE_MCP_WRITE, {
    organizationId: apiKeyCtx.organizationId,
    credentialId: apiKeyCtx.apiKeyId,
    credentialType: apiKeyCtx.credentialType,
    endpoint: "/api/execute/node",
  });
  if (scopeError) {
    return scopeError;
  }

  // Enter ALS error context so plugin step errors carry org labels
  await enterApiExecuteErrorContext(apiKeyCtx.organizationId);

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

  const executionGuard = await enforceExecutionLimit(apiKeyCtx.organizationId);
  if (executionGuard.blocked) {
    return executionGuard.response;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  // #2004: this route has no dry-run support. A top-level `simulate` used to
  // be dropped by validateRequest's fixed whitelist and the step broadcast
  // for real -- the same accept-and-broadcast defect as the protocol route,
  // reached through a different mechanism. `config.simulate` survives the
  // whitelist and stripReservedConfig and reaches the step, which ignores it.
  // Refuse both loudly, before the whitelist and before the idempotency key
  // is reserved.
  const simulateBody =
    refuseSimulateBody(body) ?? refuseSimulateBody(body, "config");
  if (simulateBody) {
    return simulateBody;
  }

  const validation = validateRequest(body);
  if (!validation.valid) {
    return NextResponse.json(
      { error: validation.error },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  const { actionType, config, integrationId, network } = validation.data;

  // Gating keys can ride inside caller config; merge them in so ownership,
  // wallet, and spending-cap checks cannot be bypassed by nesting them there.
  const configNetwork =
    typeof config.network === "string" && config.network.trim() !== ""
      ? config.network
      : undefined;
  const configIntegrationId =
    typeof config.integrationId === "string" &&
    config.integrationId.trim() !== ""
      ? config.integrationId
      : undefined;
  const effectiveNetwork = network ?? configNetwork;
  const effectiveIntegrationId = integrationId ?? configIntegrationId;

  const resolved = resolveAction(actionType);
  if (!resolved) {
    return NextResponse.json(
      { error: `Unknown action type: ${actionType}` },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  const featureGuard = await enforceWorkflowFeatures(
    [{ id: resolved.actionType, actionType: resolved.actionType }],
    apiKeyCtx.organizationId
  );
  if (featureGuard.blocked) {
    return featureGuard.response;
  }

  // The same Send as checks a workflow save runs. On a chain without a relay the
  // step refuses an explicit Private relay; the old flag alone sends publicly.
  const sendModeCheck = await validateSendModeForSave(
    [
      {
        id: "direct",
        data: {
          config: {
            ...config,
            actionType: resolved.actionType,
            network: effectiveNetwork,
          },
        },
      },
    ],
    { direct: true, organizationId: apiKeyCtx.organizationId }
  );
  if (!sendModeCheck.valid) {
    return NextResponse.json(
      { error: sendModeCheck.issues[0].message },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  if (effectiveIntegrationId) {
    const owned = await verifyIntegrationOwnership(
      effectiveIntegrationId,
      apiKeyCtx.organizationId
    );
    if (!owned) {
      return NextResponse.json(
        {
          error:
            "Integration not found or does not belong to this organization",
        },
        { status: HttpStatus.FORBIDDEN }
      );
    }
  }

  const resolvedRefs = {
    network: effectiveNetwork,
    integrationId: effectiveIntegrationId,
  };

  // Idempotency: reserve the key before any state-changing node execution.
  const idem = await beginIdempotentFromRequest({
    request,
    organizationId: apiKeyCtx.organizationId,
    scope: `execute:node:${actionType}`,
    requestBody: body,
  });
  if (idem) {
    const early = idempotencyEarlyResponse(idem);
    if (early) {
      return applyRateLimitHeaders(
        NextResponse.json(early.body, { status: early.status }),
        rateLimit
      );
    }
  }

  if (effectiveNetwork) {
    const walletError = await requireWallet(apiKeyCtx.organizationId);
    if (walletError) {
      // Pre-broadcast gating failure: release for a clean retry.
      return recordIdempotentResponse(idem, walletError, "release");
    }

    // Concurrency back-pressure before broadcasting. Release the idempotency
    // key on a 429 so a retry is not blocked by a stale in-progress record.
    const concurrency = await enforceDirectExecutionConcurrency(
      apiKeyCtx.organizationId
    );
    if (concurrency) {
      return recordIdempotentResponse(idem, concurrency, "release");
    }

    // Charge native value moved against the daily cap: transfer-funds forwards
    // `amount`, a contract write forwards `ethValue`. Other actions (token
    // transfer/approve, off-chain steps) move no native value.
    //
    // A protocol write may register a transform on its value field (the
    // LayerZero OFT send takes wei), and the step applies it before it
    // broadcasts. This route reserves BEFORE the step runs and then tells
    // the step not to reserve again (valueCapReserved below), so the
    // reservation has to run the same transform or it charges the raw wei
    // figure as ether - 10^18 times what is broadcast - while the step's
    // correct charge is skipped. Resolved from the same action id and
    // network the step is handed, and fails closed when the action cannot
    // be found and a string value is present.
    const reservationConfig = await protocolReservationConfig(
      resolved.importer.stepFunction,
      resolved.actionType,
      effectiveNetwork,
      validation.data.config
    );
    if (!reservationConfig.ok) {
      return recordIdempotentResponse(
        idem,
        NextResponse.json(
          { error: reservationConfig.error },
          { status: HttpStatus.BAD_REQUEST }
        ),
        "release"
      );
    }
    const parsedValue = parseNodeNativeValueWei(
      resolved.importer.stepFunction,
      reservationConfig.config
    );
    if (!parsedValue.ok) {
      return recordIdempotentResponse(
        idem,
        NextResponse.json(
          { error: parsedValue.error },
          { status: HttpStatus.BAD_REQUEST }
        ),
        "release"
      );
    }

    // Strip the same reserved keys executeNode removes so the persisted audit
    // input matches what the step actually received (see stripReservedConfig),
    // but preserve the non-honored ones under _rejectedConfig so the audit log
    // still shows the attempt (see withRejectedConfig).
    const redactedInput = redactInput(
      withRejectedConfig(
        {
          actionType: validation.data.actionType,
          ...stripReservedConfig(validation.data.config),
        },
        validation.data.config,
        REJECTED_AUDIT_KEYS
      )
    );
    const reserve = await checkAndReserveExecution({
      organizationId: apiKeyCtx.organizationId,
      apiKeyId: apiKeyCtx.apiKeyId,
      type: resolved.actionType,
      network: effectiveNetwork,
      input: redactedInput,
      reserved:
        parsedValue.kind === "solana"
          ? { kind: "solana", valueLamports: parsedValue.valueLamports }
          : { kind: "evm", valueWei: parsedValue.valueWei },
      paygOverflow: executionGuard.limitResult?.paygOverflow === true,
    });
    if (!reserve.allowed) {
      return applyRateLimitHeaders(
        await recordIdempotentResponse(
          idem,
          NextResponse.json(
            { error: reserve.reason },
            { status: HttpStatus.FORBIDDEN }
          ),
          "release"
        ),
        rateLimit
      );
    }

    // executeNode settles the idempotency record (finalize/failed) per branch.
    return applyRateLimitHeaders(
      await executeNode(
        validation.data,
        resolved,
        apiKeyCtx,
        idem,
        reserve.executionId,
        resolvedRefs
      ),
      rateLimit
    );
  }

  return applyRateLimitHeaders(
    await executeNode(
      validation.data,
      resolved,
      apiKeyCtx,
      idem,
      undefined,
      resolvedRefs
    ),
    rateLimit
  );
}

/** Runs in an RPC collector so the execution row records its endpoints. */
export function POST(request: Request): Promise<NextResponse> {
  return runWithRpcAttribution(() => handlePost(request));
}
