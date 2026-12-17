import { HttpStatus } from "@/lib/http-status";
import "server-only";
import "@/protocols";

import { NextResponse } from "next/server";
import { resolveAbi } from "@/lib/abi/cache";
import { enforceExecutionLimit } from "@/lib/billing/execution-guard";
import { enterApiExecuteErrorContext } from "@/lib/db/org-helpers";
import { resolvePayableEther } from "@/lib/execute/protocol-eth-value";
import { enforceWorkflowFeatures } from "@/lib/features/route-guard";
import {
  beginIdempotentFromRequest,
  dispositionForExecutionOutcome,
  type IdempotencyOutcome,
  idempotencyEarlyResponse,
  recordIdempotentResponse,
  withIdempotencyHeartbeat,
} from "@/lib/idempotency";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { requireScope } from "@/lib/middleware/require-scope";
import { checkProtocolOnchainGuards } from "@/lib/protocol-input-guards-onchain";
import { getProtocol, resolveContractAddress } from "@/lib/protocol-registry";
import { applyRateLimitHeaders } from "@/lib/rate-limit-headers";
import { rpcScopeFromStep } from "@/lib/rpc/engine";
import { RPC_SELECTION_CONFIG_KEY } from "@/lib/rpc/engine/scope";
import { runWithRpcAttribution } from "@/lib/rpc/engine/step-attribution";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import { scrubErrorText } from "@/lib/rpc/scrub-rpc-urls";
import { PLUGIN_STEP_IMPORTERS } from "@/lib/step-registry";
import {
  type ProtocolMeta,
  resolveProtocolMeta,
} from "@/plugins/protocol/steps/resolve-protocol-meta";
import {
  type ReadContractCoreInput,
  readContractCore,
} from "@/plugins/web3/steps/read-contract-core";
import {
  type WriteContractCoreInput,
  writeContractCore,
} from "@/plugins/web3/steps/write-contract-core";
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
import { buildProtocolFunctionArgs } from "../_lib/protocol-function-args";
import { checkRateLimit } from "../_lib/rate-limit";
import { parseNativeValueEther } from "../_lib/reserved-value";
import { refuseSimulateBody, rejectSimulateQuery } from "../_lib/simulate-flag";
import { checkAndReserveExecution } from "../_lib/spending-cap";
import type { ExecuteResponse } from "../_lib/types";
import { requireWallet } from "../_lib/wallet-check";

async function executeProtocolAction(
  actionType: string,
  chainFreeMeta: ProtocolMeta,
  body: Record<string, unknown>,
  organizationId: string,
  apiKeyId: string,
  idem: IdempotencyOutcome | null
): Promise<NextResponse> {
  // KEEP-490: accept `chainId` as the canonical input, with `network` as a
  // deprecated alias. Either field may carry the numeric chain ID (1, 11155111)
  // or a known chain name/slug ("ethereum", "sepolia", "base"). Downstream
  // helpers (contract.addresses, resolveAbi, the chain adapter) are keyed by
  // numeric chainId, so normalize here once.
  const rawNetwork = String(body.chainId ?? body.network ?? "");
  if (!rawNetwork) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          success: false,
          error:
            "Missing required field: chainId (or network, which is a deprecated alias)",
        },
        { status: HttpStatus.BAD_REQUEST }
      )
    );
  }

  let resolvedChainId: number;
  try {
    resolvedChainId = getChainIdFromNetwork(rawNetwork);
  } catch (err: unknown) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          success: false,
          error: scrubErrorText(err),
        },
        { status: HttpStatus.BAD_REQUEST }
      )
    );
  }
  const network = String(resolvedChainId);

  // The L2 slug aliases are chain-scoped, so the chain has to be normalized
  // before the action type can be resolved: an integration still calling a
  // slug the wstETH/sUSDS L2 split renamed binds the L2 contract key here,
  // matching what the workflow read/write steps do.
  //
  // The `??` never fires. The caller only dispatches here after resolving the
  // same action type without a chain, and the chain steers nothing but
  // resolveRenamedAction, which returns the declared action unchanged when no
  // alias applies. Adding a network cannot turn a resolvable action type into
  // an unresolvable one, so there is no unresolvable case left to answer with
  // a 400 - an action type that names nothing is already rejected with a 501
  // by the handler below.
  const meta =
    resolveProtocolMeta({ _actionType: actionType, network }) ?? chainFreeMeta;

  const protocol = getProtocol(meta.protocolSlug);
  if (!protocol) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          success: false,
          error: `Unknown protocol: ${meta.protocolSlug}`,
        },
        { status: HttpStatus.BAD_REQUEST }
      )
    );
  }

  const contract = protocol.contracts[meta.contractKey];
  if (!contract) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          success: false,
          error: `Unknown contract key "${meta.contractKey}" in protocol "${meta.protocolSlug}"`,
        },
        { status: HttpStatus.BAD_REQUEST }
      )
    );
  }

  const contractAddress = resolveContractAddress(
    contract,
    network,
    String(body.contractAddress ?? "")
  );

  if (!contractAddress) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          success: false,
          error: contract.userSpecifiedAddress
            ? `Missing contract address for "${meta.contractKey}"`
            : `Protocol "${meta.protocolSlug}" contract "${meta.contractKey}" is not deployed on chain ${network} (input: "${rawNetwork}")`,
        },
        { status: HttpStatus.BAD_REQUEST }
      )
    );
  }

  let resolvedAbi: string;
  try {
    const abiResult = await resolveAbi({
      contractAddress,
      network,
      abi: contract.abi,
      rpcScope: rpcScopeFromStep(body, organizationId),
    });
    resolvedAbi = abiResult.abi;
  } catch (err: unknown) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          success: false,
          error: `Failed to resolve ABI: ${err instanceof Error ? err.message : String(err)}`,
        },
        { status: HttpStatus.BAD_REQUEST }
      )
    );
  }

  const argsResult = buildProtocolFunctionArgs(
    body,
    meta.protocolSlug,
    meta.contractKey,
    meta.functionName,
    // Normalized above: the body may carry `chainId`, the deprecated `network`
    // alias, or a chain name, and the guards index addresses by chain id.
    network
  );
  if (!argsResult.ok) {
    // Pre-broadcast validation: release so the same key can retry with a
    // complete body instead of caching a client mistake for 24h.
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          success: false,
          error: argsResult.error,
          field: argsResult.field,
        },
        { status: HttpStatus.BAD_REQUEST }
      ),
      "release"
    );
  }
  const { functionArgs, payerParam } = argsResult;

  if (meta.actionType === "read") {
    const coreInput: ReadContractCoreInput = {
      contractAddress,
      network,
      abi: resolvedAbi,
      abiFunction: meta.functionName,
      functionArgs,
      [RPC_SELECTION_CONFIG_KEY]: body[RPC_SELECTION_CONFIG_KEY],
      _context: { organizationId },
    };
    const result = await readContractCore(coreInput);
    return recordIdempotentResponse(idem, NextResponse.json(result));
  }

  // KEEP-793 / A-07: protocol write actions sign and broadcast a real tx from
  // the org wallet, so they must clear the same gates as every other direct
  // write path (transfer, contract-call, check-and-execute): plan execution
  // limit, wallet presence, daily spend cap, and a recorded directExecutions
  // audit row. Reads above stay ungated. Each gate fails before any broadcast,
  // so it releases the idempotency lock for a clean retry instead of finalizing
  // the error against the key.
  const executionGuard = await enforceExecutionLimit(organizationId);
  if (executionGuard.blocked) {
    return recordIdempotentResponse(idem, executionGuard.response, "release");
  }

  const concurrency = await enforceDirectExecutionConcurrency(organizationId);
  if (concurrency) {
    return recordIdempotentResponse(idem, concurrency, "release");
  }

  const walletError = await requireWallet(organizationId);
  if (walletError) {
    return recordIdempotentResponse(idem, walletError, "release");
  }

  // Read the payable value from the action's declared source (the OFT
  // send's nativeFee, every other action's ethValue), then run the action's
  // registered ethValue transform (a value field typed in wei, as
  // LayerZero's OFT send is) before anything reads the value, so the cap
  // reservation below and writeContractCore see the same ether string the
  // workflow step would produce. An action with no transform gets its
  // value through exactly as before. Refuses, rather than guesses, when the
  // action cannot be resolved and a value is present.
  const payableValue = resolvePayableEther(body, meta);
  if (!payableValue.ok) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        { success: false, error: payableValue.error },
        { status: HttpStatus.BAD_REQUEST }
      ),
      "release"
    );
  }
  const ethValue = payableValue.value ? String(payableValue.value) : undefined;
  // Charge any native value forwarded by the protocol write against the cap.
  const parsedValue = parseNativeValueEther(ethValue);
  if (!parsedValue.ok) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        { success: false, error: parsedValue.error },
        { status: HttpStatus.BAD_REQUEST }
      ),
      "release"
    );
  }

  // Guards that need a round trip. Placed just above the first gate that
  // costs the caller anything: the limit and concurrency checks above only
  // read counters and answer 429, so an org already at its limit should get
  // that answer without this endpoint issuing an ownerOf read per request.
  // Shared with the workflow write step.
  const onchainGuard = await checkProtocolOnchainGuards({
    protocolSlug: meta.protocolSlug,
    functionName: meta.functionName,
    inputs: body,
    network,
    organizationId,
  });
  if (!onchainGuard.ok) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        {
          success: false,
          error: onchainGuard.error,
          field: onchainGuard.field,
        },
        { status: HttpStatus.BAD_REQUEST }
      ),
      "release"
    );
  }

  const reserve = await checkAndReserveExecution({
    organizationId,
    apiKeyId,
    type: "protocol-action",
    network,
    input: redactInput(withRejectedSignerOverride(body, body)),
    reserved: { kind: "evm", valueWei: parsedValue.valueWei },
    paygOverflow: executionGuard.limitResult?.paygOverflow === true,
  });
  if (!reserve.allowed) {
    return recordIdempotentResponse(
      idem,
      NextResponse.json(
        { success: false, error: reserve.reason },
        { status: HttpStatus.FORBIDDEN }
      ),
      "release"
    );
  }
  const { executionId } = reserve;
  await markRunning(executionId);

  const coreInput: WriteContractCoreInput = {
    contractAddress,
    network,
    abi: resolvedAbi,
    abiFunction: meta.functionName,
    functionArgs,
    ethValue,
    payerParam,
    [RPC_SELECTION_CONFIG_KEY]: body[RPC_SELECTION_CONFIG_KEY],
    _context: { organizationId },
  };
  const result = await withIdempotencyHeartbeat(idem, () =>
    writeContractCore(coreInput)
  );

  // completeExecution independently re-verifies the claimed transaction
  // against the chain (KEEP-966) -- its returned outcome, not result.success,
  // is authoritative for the response and idempotency cache.
  let outcome: CompleteExecutionOutcome;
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
      transactionLink: result.transactionLink,
      rejection: result.rejection,
      errorClass: result.errorClass,
    });
    outcome = {
      status: settled.status,
      ...(settled.status === "failed" ? { error: result.error } : {}),
    };
  }

  // Match contract-call / transfer: expose executionId so callers can poll
  // /api/execute/{executionId}/status and idempotency can bind resourceId.
  // write-contract-core sets transactionHash and transactionLink whenever a
  // broadcast hash exists, including on failure, so reverted txs stay
  // look-up-able in the explorer.
  // `error` is only on status "failed". `unconfirmed` is poll-only: a caller
  // that treats any error string as a terminal failure will rotate the key
  // and double-broadcast a tx that may still land.
  const responseBody: ExecuteResponse = {
    executionId,
    status: outcome.status,
    ...(result.transactionHash
      ? { transactionHash: result.transactionHash }
      : {}),
    ...(result.transactionLink
      ? { transactionLink: result.transactionLink }
      : {}),
    ...(outcome.status === "failed" && outcome.error
      ? { error: outcome.error }
      : {}),
    ...(!result.success && outcome.status === "failed" && result.rejection
      ? { rejection: result.rejection }
      : {}),
    ...(!result.success && outcome.status === "failed" && result.errorClass
      ? { errorClass: result.errorClass }
      : {}),
  };

  const disposition = dispositionForExecutionOutcome(outcome.status, result);

  return recordIdempotentResponse(
    idem,
    NextResponse.json(responseBody, { status: HttpStatus.ACCEPTED }),
    disposition
  );
}

type SlugRouteContext = { params: Promise<{ slug: string[] }> };

async function handlePost(
  request: Request,
  { params }: SlugRouteContext
): Promise<NextResponse> {
  const { slug } = await params;
  const actionType = slug.join("/");

  if (slug.length < 2) {
    return NextResponse.json(
      { error: `Invalid action type: ${actionType}` },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  // Verify the action exists in the registry
  if (!PLUGIN_STEP_IMPORTERS[actionType]) {
    return NextResponse.json(
      { error: `Unknown action: ${actionType}` },
      { status: HttpStatus.NOT_FOUND }
    );
  }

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
    endpoint: `/api/execute/${actionType}`,
  });
  if (scopeError) {
    return scopeError;
  }

  // Enter ALS error context so plugin step errors carry org labels
  await enterApiExecuteErrorContext(apiKeyCtx.organizationId);

  const featureGuard = await enforceWorkflowFeatures(
    [{ id: actionType, actionType }],
    apiKeyCtx.organizationId
  );
  if (featureGuard.blocked) {
    return featureGuard.response;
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

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: HttpStatus.BAD_REQUEST }
    );
  }

  // #2004 (the severe half): this route has no dry-run support, and a body
  // `simulate` used to fall through as an unknown field while the protocol
  // action broadcast for real (issue #1929). Refuse it loudly, before the
  // idempotency key is reserved so a refused request consumes no execution
  // and leaves no lock to release.
  const simulateBody = refuseSimulateBody(body);
  if (simulateBody) {
    return simulateBody;
  }

  const idem = await beginIdempotentFromRequest({
    request,
    organizationId: apiKeyCtx.organizationId,
    scope: `execute:${actionType}`,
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

  try {
    // Try protocol action first (covers all protocol read/write tools)
    const meta = resolveProtocolMeta({ _actionType: actionType });
    if (meta) {
      const response = await executeProtocolAction(
        actionType,
        meta,
        body,
        apiKeyCtx.organizationId,
        apiKeyCtx.apiKeyId,
        idem
      );
      return applyRateLimitHeaders(response, rateLimit);
    }

    // Non-protocol actions are not yet supported via direct execution. This
    // never broadcasts, so release the lock for a clean retry.
    return applyRateLimitHeaders(
      await recordIdempotentResponse(
        idem,
        NextResponse.json(
          {
            error: `Direct execution not supported for "${actionType}". Use workflow execution instead.`,
            hint: "Create a workflow with this action and execute it via workflow_execute.",
          },
          { status: HttpStatus.NOT_IMPLEMENTED }
        ),
        "release"
      ),
      rateLimit
    );
  } catch (err: unknown) {
    const message =
      err instanceof Error ? scrubErrorText(err) : "Unknown error";
    // A thrown error may have left a tx mid-broadcast: finalize as failed so a
    // retry replays the failure instead of re-broadcasting.
    return applyRateLimitHeaders(
      await recordIdempotentResponse(
        idem,
        NextResponse.json(
          { success: false, error: message },
          { status: HttpStatus.INTERNAL_SERVER_ERROR }
        ),
        "failed"
      ),
      rateLimit
    );
  }
}

/** Runs in an RPC collector so the execution row records its endpoints. */
export function POST(
  request: Request,
  context: SlugRouteContext
): Promise<NextResponse> {
  return runWithRpcAttribution(() => handlePost(request, context));
}
