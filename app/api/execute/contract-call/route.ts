import { simulationHttpStatus } from "@/app/api/execute/_lib/simulation-response";
import { HttpStatus } from "@/lib/http-status";
import "server-only";

import { NextResponse } from "next/server";
import { resolveAbi } from "@/lib/abi/cache";
import {
  type AbiItem,
  describeAmbiguousKey,
  resolveAbiFunction,
} from "@/lib/abi/utils";
import { enforceExecutionLimit } from "@/lib/billing/execution-guard";
import { enterApiExecuteErrorContext } from "@/lib/db/org-helpers";
import { simulateContractCall } from "@/lib/execute/simulate";
import {
  type SimulateSequenceCall,
  simulateCallSequence,
} from "@/lib/execute/simulate-sequence";
import {
  beginIdempotentFromRequest,
  dispositionForExecutionOutcome,
  type IdempotencyOutcome,
  idempotencyEarlyResponse,
  recordIdempotentResponse,
  withIdempotencyHeartbeat,
} from "@/lib/idempotency";
import { SCOPE_MCP_READ, SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { requireScope } from "@/lib/middleware/require-scope";
import { applyRateLimitHeaders } from "@/lib/rate-limit-headers";
import { type RpcScope, rpcScopeFromStep } from "@/lib/rpc/engine";
import { RPC_SELECTION_CONFIG_KEY } from "@/lib/rpc/engine/scope";
import { runWithRpcAttribution } from "@/lib/rpc/engine/step-attribution";
import { getErrorMessage } from "@/lib/utils";
import { normalizeErrorAbiDocuments } from "@/lib/web3/extra-error-abis";
import { readContractCore } from "@/plugins/web3/steps/read-contract-core";
import { writeContractCore } from "@/plugins/web3/steps/write-contract-core";
import { validateApiKey } from "../_lib/auth";
import { enforceDirectExecutionConcurrency } from "../_lib/concurrency-limit";
import {
  type CompleteExecutionOutcome,
  completeExecution,
  failExecution,
  markRunning,
  redactInput,
  withRejectedSignerOverride,
} from "../_lib/execution-service";
import { readGasLimitMultiplier } from "../_lib/gas-limit-multiplier";
import { checkRateLimit } from "../_lib/rate-limit";
import { isRawCalldataRequest, resolveRawCalldata } from "../_lib/raw-calldata";
import { parseNativeValueEther } from "../_lib/reserved-value";
import { parseSimulateFlag, rejectSimulateQuery } from "../_lib/simulate-flag";
import { sequenceHttpStatus } from "../_lib/simulation-response";
import { checkAndReserveExecution } from "../_lib/spending-cap";
import type { ExecuteResponse } from "../_lib/types";
import { validateContractCallInput } from "../_lib/validate";
import { requireWallet } from "../_lib/wallet-check";

function findFunctionInAbi(
  abi: string,
  functionName: string
): { entry: AbiItem } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(abi);
  } catch {
    return { error: "Invalid ABI JSON" };
  }

  if (!Array.isArray(parsed)) {
    return { error: "ABI must be a JSON array" };
  }

  const resolution = resolveAbiFunction(parsed, functionName);

  if (resolution.status === "ambiguous") {
    return { error: describeAmbiguousKey(functionName, resolution.candidates) };
  }

  if (resolution.status !== "found") {
    return { error: `Function '${functionName}' not found in ABI` };
  }

  return { entry: resolution.entry };
}

async function resolveAbiForRequest(
  body: Record<string, unknown>,
  rpcScope: RpcScope
): Promise<{ abi: string } | { error: string }> {
  if (typeof body.abi === "string" && body.abi.trim() !== "") {
    return { abi: body.abi };
  }

  try {
    const resolved = await resolveAbi({
      contractAddress: body.contractAddress as string,
      network: body.network as string,
      rpcScope,
    });
    return { abi: resolved.abi };
  } catch (err: unknown) {
    return {
      error: `ABI is required. Could not auto-fetch ABI: ${getErrorMessage(err)}`,
    };
  }
}

async function handleReadCall(
  body: Record<string, unknown>,
  resolvedAbi: string,
  organizationId: string,
  errorAbis: string[]
): Promise<NextResponse> {
  const result = await readContractCore({
    contractAddress: body.contractAddress as string,
    network: body.network as string,
    abi: resolvedAbi,
    abiFunction: body.functionName as string,
    functionArgs: body.functionArgs as string | undefined,
    // #2430: decode-only. The read is encoded from `abi` exactly as before;
    // these only join the interface a revert is decoded against.
    errorAbis,
    [RPC_SELECTION_CONFIG_KEY]: body[RPC_SELECTION_CONFIG_KEY],
    _context: { organizationId },
  });

  if (result.success) {
    return NextResponse.json(
      { result: result.result },
      { status: HttpStatus.OK }
    );
  }

  return NextResponse.json(
    { error: result.error },
    { status: HttpStatus.BAD_REQUEST }
  );
}

async function handleSimulateCall(
  body: Record<string, unknown>,
  resolvedAbi: string,
  organizationId: string,
  errorAbis: string[]
): Promise<NextResponse> {
  const walletError = await requireWallet(organizationId);
  if (walletError) {
    return walletError;
  }

  const result = await simulateContractCall({
    organizationId,
    network: body.network as string,
    contractAddress: body.contractAddress as string,
    abi: resolvedAbi,
    functionName: body.functionName as string,
    functionArgs: body.functionArgs as string | undefined,
    value: body.value as string | undefined,
    errorAbis,
  });

  return NextResponse.json(result, {
    status: simulationHttpStatus(result),
  });
}

/**
 * A dry run of several calls in order, each against the state the one before
 * it produced. Never broadcasts, so it stops at the simulator rather than
 * joining the read/write dispatch below.
 */
async function handleSimulateSequence(
  body: Record<string, unknown>,
  organizationId: string,
  simulate: boolean
): Promise<NextResponse> {
  if (!simulate) {
    return NextResponse.json(
      {
        error:
          "calls describes a dry run of a sequence; send simulate: true, or send a single call to broadcast",
        field: "calls",
        details:
          "This endpoint broadcasts one transaction per request. A sequence is simulated, never sent as a unit.",
      },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  const walletError = await requireWallet(organizationId);
  if (walletError) {
    return walletError;
  }

  const rawCalls = body.calls as Record<string, unknown>[];
  const calls: SimulateSequenceCall[] = [];
  for (const [index, call] of rawCalls.entries()) {
    // Each call resolves its own ABI: a sequence usually spans two contracts,
    // and a top-level `abi` is the fallback only when the call omits one.
    const abiResult = await resolveAbiForRequest(
      { ...call, abi: call.abi ?? body.abi, network: body.network },
      rpcScopeFromStep(body, organizationId)
    );
    if ("error" in abiResult) {
      return NextResponse.json(
        { error: abiResult.error, field: `calls[${index}].abi` },
        { status: HttpStatus.BAD_REQUEST }
      );
    }
    calls.push({
      contractAddress: call.contractAddress as string,
      abi: abiResult.abi,
      functionName: call.functionName as string,
      functionArgs: call.functionArgs as string | undefined,
      value: call.value as string | undefined,
    });
  }

  const result = await simulateCallSequence({
    organizationId,
    network: body.network as string,
    calls,
  });

  return NextResponse.json(result, {
    status: sequenceHttpStatus(result.results),
  });
}

async function handleWriteCall(
  body: Record<string, unknown>,
  resolvedAbi: string,
  organizationId: string,
  apiKeyId: string,
  idem: IdempotencyOutcome | null,
  paygOverflow: boolean,
  errorAbis: string[]
): Promise<NextResponse> {
  const walletError = await requireWallet(organizationId);
  if (walletError) {
    // Pre-broadcast gating failure: release for a clean retry.
    return recordIdempotentResponse(idem, walletError, "release");
  }

  const redactedInput = redactInput(withRejectedSignerOverride(body, body));
  // Charge any native ETH value sent with the call against the daily value cap.
  const parsedValue = parseNativeValueEther(body.value as string | undefined);
  if (!parsedValue.ok) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        { error: parsedValue.error, field: "value" },
        { status: HttpStatus.BAD_REQUEST }
      ),
      "release"
    );
  }
  const reserve = await checkAndReserveExecution({
    organizationId,
    apiKeyId,
    type: "contract-call",
    network: body.network as string,
    input: redactedInput,
    reserved: { kind: "evm", valueWei: parsedValue.valueWei },
    paygOverflow,
  });
  if (!reserve.allowed) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        { error: reserve.reason },
        { status: HttpStatus.FORBIDDEN }
      ),
      "release"
    );
  }
  const { executionId } = reserve;

  await markRunning(executionId);

  const result = await withIdempotencyHeartbeat(idem, () =>
    writeContractCore({
      contractAddress: body.contractAddress as string,
      network: body.network as string,
      abi: resolvedAbi,
      abiFunction: body.functionName as string,
      functionArgs: body.functionArgs as string | undefined,
      errorAbis,
      ethValue: body.value as string | undefined,
      gasLimitMultiplier: readGasLimitMultiplier(body.gasLimitMultiplier),
      priorityFeeGwei: body.priorityFeeGwei as string | undefined,
      [RPC_SELECTION_CONFIG_KEY]: body[RPC_SELECTION_CONFIG_KEY],
      _context: { organizationId },
    })
  );

  // completeExecution independently re-verifies the claimed transaction
  // against the chain (KEEP-966) -- its returned outcome, not result.success,
  // is authoritative for the response and idempotency cache.
  let outcome: CompleteExecutionOutcome = {
    status: "failed",
    error: result.success ? undefined : result.error,
  };
  if (result.success) {
    outcome = await completeExecution(executionId, {
      transactionHash: result.transactionHash,
      transactionLink: result.transactionLink,
      chainId: result.chainId,
      gasUsedWei: result.gasUsed,
      gasPriceWei: result.effectiveGasPrice,
      output: result as unknown as Record<string, unknown>,
    });
  } else {
    // A failure that already reached the chain carries its hash, so the
    // execution records which transaction failed and what the chain said about
    // it. failExecution decides from that receipt whether this is terminal or
    // a broadcast that may still land, and its verdict is authoritative.
    const settled = await failExecution(executionId, result.error, {
      transactionHash: result.transactionHash,
      chainId: result.chainId,
      sponsored: result.sponsored,
      broadcastAttempted: result.broadcastAttempted,
    });
    outcome = { status: settled.status, error: result.error };
  }

  // The hash is returned whenever one exists, not only when the write
  // succeeded. A call that broadcast and then reverted -- or broadcast and
  // then could not be read back -- comes back with success: false and a hash
  // (write-contract-core.ts sets it from
  // broadcastTransactionHash), and that is exactly the case where the caller
  // needs it -- to look up what the chain said about a write it has already
  // paid for. The failure branch above already reads that hash and records it
  // against the execution, so withholding it from the response leaves the
  // caller with less than the row it just wrote.
  //
  // transactionLink is returned whenever core set one, including a
  // sponsored-relay failure that still produced an explorer URL.
  const responseBody: ExecuteResponse = {
    executionId,
    status: outcome.status,
    ...(result.transactionHash
      ? { transactionHash: result.transactionHash }
      : {}),
    ...(result.transactionLink
      ? { transactionLink: result.transactionLink }
      : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
  };

  const disposition = dispositionForExecutionOutcome(outcome.status, result);

  return recordIdempotentResponse(
    idem,
    NextResponse.json(responseBody, { status: HttpStatus.ACCEPTED }),
    disposition
  );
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
  // silently ignored. This route honours the flag only in the body; the
  // old "query string must NOT be honoured" position is retired deliberately
  // -- a family where transfer rejects and this route ignores is the worst
  // of the three uniform answers.
  const simulateQuery = rejectSimulateQuery(request);
  if (simulateQuery) {
    return simulateQuery;
  }

  // Parsed before the scope gate because the required scope depends on
  // whether this is a dry run.
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  // KEEP-1927: abiFunction is the workflow web3 action node's name for this
  // same value; accept it as an alias so payloads copied between the two
  // layers bind without a rename. Keyed on the key being absent rather than on
  // its value being usable, which is the same test the conflict check in
  // _lib/schemas applies: a body carrying both keys is never filled in here,
  // and a differing pair is rejected there (400) instead of broadcasting under
  // one of the two names.
  if (!("functionName" in body) && "abiFunction" in body) {
    body.functionName = body.abiFunction;
  }

  const simulateFlag = parseSimulateFlag(body);
  if (!simulateFlag.ok) {
    return NextResponse.json(
      { error: simulateFlag.error, field: "simulate" },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  // A dry run never signs, broadcasts, or reserves, so mcp:read satisfies it.
  // parseSimulateFlag is strict-boolean, so a non-boolean `simulate` is
  // rejected above rather than downgrading the requirement.
  const scopeError = requireScope(
    apiKeyCtx.scope,
    simulateFlag.simulate ? SCOPE_MCP_READ : SCOPE_MCP_WRITE,
    {
      organizationId: apiKeyCtx.organizationId,
      credentialId: apiKeyCtx.apiKeyId,
      credentialType: apiKeyCtx.credentialType,
      endpoint: "/api/execute/contract-call",
    }
  );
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

  const validation = validateContractCallInput(body);
  if (!validation.valid) {
    return NextResponse.json(validation.error, {
      status: HttpStatus.BAD_REQUEST,
    });
  }

  // KEEP-490: collapse `chainId` (canonical) and `network` (deprecated alias)
  // onto a single field so the downstream read sites do not have to know about
  // both. The core helpers normalize chain names/IDs internally.
  if (body.chainId !== undefined && body.network === undefined) {
    body.network = String(body.chainId);
  }

  // Before the single-call ABI resolution below, which has no one
  // contractAddress to work from when the body describes a sequence.
  if (Array.isArray(body.calls)) {
    return applyRateLimitHeaders(
      await handleSimulateSequence(
        body,
        apiKeyCtx.organizationId,
        simulateFlag.simulate
      ),
      rateLimit
    );
  }

  // Decode `data` here so everything below keeps seeing a named function with
  // typed arguments.
  if (isRawCalldataRequest(body)) {
    const rawAbi = await resolveAbiForRequest(
      body,
      rpcScopeFromStep(body, apiKeyCtx.organizationId)
    );
    if ("error" in rawAbi) {
      return NextResponse.json(
        { error: rawAbi.error, field: "abi" },
        { status: HttpStatus.BAD_REQUEST }
      );
    }
    const decoded = resolveRawCalldata(body.data as string, rawAbi.abi);
    if ("error" in decoded) {
      return NextResponse.json(
        { error: decoded.error, field: "data" },
        { status: HttpStatus.BAD_REQUEST }
      );
    }
    body.functionName = decoded.functionName;
    body.functionArgs = decoded.functionArgs;
    body.abi = rawAbi.abi;
    body.data = undefined;
  }

  const abiResult = await resolveAbiForRequest(
    body,
    rpcScopeFromStep(body, apiKeyCtx.organizationId)
  );
  if ("error" in abiResult) {
    return NextResponse.json(
      { error: abiResult.error, field: "abi" },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  const resolvedAbi = abiResult.abi;

  // #2430: the extras are read once, after the schema has already refused a
  // malformed one, so the decode sites cannot disagree about what they are.
  const errorAbis = normalizeErrorAbiDocuments(body.errorAbis);

  const fnResult = findFunctionInAbi(resolvedAbi, body.functionName as string);
  if ("error" in fnResult) {
    return NextResponse.json(
      { error: fnResult.error, field: "functionName" },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  const isReadOnly =
    fnResult.entry.stateMutability === "view" ||
    fnResult.entry.stateMutability === "pure";

  if (isReadOnly) {
    return applyRateLimitHeaders(
      await handleReadCall(
        body,
        resolvedAbi,
        apiKeyCtx.organizationId,
        errorAbis
      ),
      rateLimit
    );
  }

  // Dry-run path: validate inputs, simulate via provider.call + estimateGas,
  // never broadcast, never reserve a directExecutions row.
  if (simulateFlag.simulate) {
    return applyRateLimitHeaders(
      await handleSimulateCall(
        body,
        resolvedAbi,
        apiKeyCtx.organizationId,
        errorAbis
      ),
      rateLimit
    );
  }

  // Concurrency back-pressure: gate the state-changing write path only (reads
  // and simulations already returned above). Before reserving the idempotency
  // key so a 429 leaves no key to release.
  const concurrency = await enforceDirectExecutionConcurrency(
    apiKeyCtx.organizationId
  );
  if (concurrency) {
    return concurrency;
  }

  // Idempotency applies only to the state-changing write path.
  const idem = await beginIdempotentFromRequest({
    request,
    organizationId: apiKeyCtx.organizationId,
    scope: "execute:contract-call",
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

  return applyRateLimitHeaders(
    await handleWriteCall(
      body,
      resolvedAbi,
      apiKeyCtx.organizationId,
      apiKeyCtx.apiKeyId,
      idem,
      executionGuard.limitResult?.paygOverflow === true,
      errorAbis
    ),
    rateLimit
  );
}

/** Runs in an RPC collector so the execution row records its endpoints. */
export function POST(request: Request): Promise<NextResponse> {
  return runWithRpcAttribution(() => handlePost(request));
}
