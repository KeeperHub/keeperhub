import { simulationHttpStatus } from "@/app/api/execute/_lib/simulation-response";
import { HttpStatus } from "@/lib/http-status";
import "server-only";

import { NextResponse } from "next/server";
import { enforceExecutionLimit } from "@/lib/billing/execution-guard";
import { enterApiExecuteErrorContext } from "@/lib/db/org-helpers";
import {
  simulateNativeTransfer,
  simulateTokenTransfer,
} from "@/lib/execute/simulate";
import {
  beginIdempotentFromRequest,
  dispositionForExecutionOutcome,
  idempotencyEarlyResponse,
  recordIdempotentResponse,
  withIdempotencyHeartbeat,
} from "@/lib/idempotency";
import { SCOPE_MCP_READ, SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { requireScope } from "@/lib/middleware/require-scope";
import { Capability } from "@/lib/policy";
import { enforceDirectExecutionPolicy } from "@/lib/policy/direct-execution";
import { applyRateLimitHeaders } from "@/lib/rate-limit-headers";
import { runWithRpcAttribution } from "@/lib/rpc/engine/step-attribution";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import { transferFundsCore } from "@/plugins/web3/steps/transfer-funds-core";
import { transferTokenCore } from "@/plugins/web3/steps/transfer-token-core";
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
import {
  isSolanaNetwork,
  parseNativeValueEther,
  parseNativeValueLamports,
} from "../_lib/reserved-value";
import { parseSimulateFlag, rejectSimulateQuery } from "../_lib/simulate-flag";
import { checkAndReserveExecution } from "../_lib/spending-cap";
import type { ExecuteResponse } from "../_lib/types";
import { validateTokenFields, validateTransferInput } from "../_lib/validate";
import { requireWallet } from "../_lib/wallet-check";

async function handlePost(request: Request): Promise<NextResponse> {
  // 1. Auth
  const apiKeyCtx = await validateApiKey(request);
  if ("error" in apiKeyCtx) {
    return NextResponse.json(
      { error: apiKeyCtx.error },
      { status: apiKeyCtx.status }
    );
  }

  // 1.5 #2004: ?simulate= is refused on every /api/execute/* route rather
  // than silently ignored. This route honours the flag only in the body;
  // a query flag used to fall through to a real broadcast with no
  // acknowledgement that a dry run had been asked for.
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
      endpoint: "/api/execute/transfer",
    }
  );
  if (scopeError) {
    return scopeError;
  }

  // Enter ALS error context so plugin step errors carry org labels
  await enterApiExecuteErrorContext(apiKeyCtx.organizationId);

  // 2. Rate limit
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

  // 2.5 Plan execution-limit guard
  const executionGuard = await enforceExecutionLimit(apiKeyCtx.organizationId);
  if (executionGuard.blocked) {
    return executionGuard.response;
  }

  // 4. Validate input
  const validation = validateTransferInput(body);
  if (!validation.valid) {
    return NextResponse.json(validation.error, {
      status: HttpStatus.BAD_REQUEST,
    });
  }

  const tokenValidation = validateTokenFields(body);
  if (!tokenValidation.valid) {
    return NextResponse.json(tokenValidation.error, {
      status: HttpStatus.BAD_REQUEST,
    });
  }

  // KEEP-490: accept `chainId` as canonical, `network` as deprecated alias.
  // The core helper normalizes the value internally (chainId number / string,
  // or a known chain name) so we just pick whichever field is present.
  const network = String(
    (body as Record<string, unknown>).chainId ?? body.network ?? ""
  );
  const { recipientAddress, amount } = body as {
    recipientAddress: string;
    amount: string;
  };

  const isTokenTransfer = "tokenAddress" in body || "tokenConfig" in body;

  // 5. Wallet check
  const walletError = await requireWallet(apiKeyCtx.organizationId);
  if (walletError) {
    return walletError;
  }

  // 5.5 Dry-run path: validate inputs, simulate via estimateGas only,
  // never broadcast, never reserve. Token-transfer simulates resolve the
  // token address via the same parseTokenAddress helper the broadcast
  // path uses and fetch on-chain decimals when not provided.
  if (simulateFlag.simulate) {
    if (isTokenTransfer) {
      const result = await simulateTokenTransfer({
        organizationId: apiKeyCtx.organizationId,
        network,
        tokenAddress: body.tokenAddress as string | undefined,
        tokenConfig: body.tokenConfig as
          | string
          | Record<string, unknown>
          | undefined,
        recipientAddress,
        amount,
        decimals: typeof body.decimals === "number" ? body.decimals : undefined,
      });
      return NextResponse.json(result, {
        status: simulationHttpStatus(result),
      });
    }
    const nativeResult = await simulateNativeTransfer({
      organizationId: apiKeyCtx.organizationId,
      network,
      recipientAddress,
      amount,
    });
    return NextResponse.json(nativeResult, {
      status: simulationHttpStatus(nativeResult),
    });
  }

  // 5.55 Concurrency back-pressure: gate the state-changing write path only
  // (reads/simulations/replays are not throttled). Checked before reserving the
  // idempotency key so a 429 leaves no key to release.
  const concurrency = await enforceDirectExecutionConcurrency(
    apiKeyCtx.organizationId
  );
  if (concurrency) {
    return concurrency;
  }

  // 5.6 Idempotency: an Idempotency-Key lets clients retry a broadcast safely.
  // Reserve the key (per-org, across direct-execution endpoints) before doing
  // any state-changing work; a replay/conflict/in-progress short-circuits here.
  const idem = await beginIdempotentFromRequest({
    request,
    organizationId: apiKeyCtx.organizationId,
    scope: "execute:transfer",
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

  // 6. Spending cap + create execution atomically. Native transfers charge
  // their value against the daily cap for the chain family: this route serves
  // Solana too (transferFundsCore branches on a Solana chainId), so a SOL
  // transfer is parsed at 9 decimals and charged to the lamports cap rather
  // than being scaled to 18 and charged to the ETH-denominated one. Token
  // transfers move no native value so reserve 0; a known stablecoin is bounded
  // separately inside transferTokenCore, which is the choke point every
  // entrance shares.
  const redactedInput = redactInput(withRejectedSignerOverride(body, body));
  const isSolanaTransfer = isSolanaNetwork(network);
  let reservedValueWei = "0";
  let reservedValueLamports = "0";
  if (!isTokenTransfer) {
    const parsedValue = isSolanaTransfer
      ? parseNativeValueLamports(amount)
      : parseNativeValueEther(amount);
    if (!parsedValue.ok) {
      return applyRateLimitHeaders(
        await recordIdempotentResponse(
          idem,
          NextResponse.json(
            { error: parsedValue.error, field: "amount" },
            { status: HttpStatus.BAD_REQUEST }
          ),
          "release"
        ),
        rateLimit
      );
    }
    if (isSolanaTransfer) {
      reservedValueLamports = parsedValue.valueWei;
    } else {
      reservedValueWei = parsedValue.valueWei;
    }
  }
  // policy check immediately before the reservation, which is the
  // last gate before a transaction is built. The direct-execution API never
  // reaches the workflow engine, so without this the most agent-exposed surface
  // in the product would be the one surface policy did not cover.
  const policyRefusal = await enforceDirectExecutionPolicy({
    organizationId: apiKeyCtx.organizationId,
    apiKeyId: apiKeyCtx.apiKeyId,
    capability: isTokenTransfer
      ? Capability.ASSET_TRANSFER_TOKEN
      : Capability.ASSET_TRANSFER_NATIVE,
    // `network` is a normalized alias here (chain id, or a known chain name),
    // so it is resolved rather than assumed numeric.
    chainId: getChainIdFromNetwork(network) ?? undefined,
    tokenAddress: body.tokenAddress as string | undefined,
    recipient: recipientAddress,
    // EVM only: lamports are not wei, and pricing them as wei would be wrong
    // by nine orders of magnitude.
    nativeValueWei:
      isTokenTransfer || isSolanaTransfer ? undefined : reservedValueWei,
  });
  if (policyRefusal) {
    return applyRateLimitHeaders(policyRefusal, rateLimit);
  }

  const reserve = await checkAndReserveExecution({
    organizationId: apiKeyCtx.organizationId,
    apiKeyId: apiKeyCtx.apiKeyId,
    type: "transfer",
    network,
    input: redactedInput,
    reserved: isSolanaTransfer
      ? { kind: "solana", valueLamports: reservedValueLamports }
      : { kind: "evm", valueWei: reservedValueWei },
    paygOverflow: executionGuard.limitResult?.paygOverflow === true,
  });
  if (!reserve.allowed) {
    // Pre-broadcast gating failure: release so the same key can be retried.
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
  const { executionId } = reserve;

  // 7. Mark running
  await markRunning(executionId);

  // 8. Execute (heartbeat the idempotency lock across the on-chain wait).
  const context = { organizationId: apiKeyCtx.organizationId };
  const gasLimitMultiplier = readGasLimitMultiplier(body.gasLimitMultiplier);

  const result = await withIdempotencyHeartbeat(idem, () =>
    isTokenTransfer
      ? transferTokenCore({
          network,
          tokenConfig: (body.tokenConfig ?? "") as
            | string
            | Record<string, unknown>,
          tokenAddress: body.tokenAddress as string | undefined,
          recipientAddress,
          amount,
          gasLimitMultiplier,
          _context: context,
        })
      : transferFundsCore({
          network,
          recipientAddress,
          amount,
          gasLimitMultiplier,
          _context: context,
        })
  );

  // 9. Handle result. completeExecution independently re-verifies the claimed
  // transaction against the chain (KEEP-966) -- its returned outcome, not
  // result.success, is authoritative for the response and idempotency cache.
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

  // 10. Return. A failed broadcast/verification is finalized (not released)
  // so a retry replays the failure instead of re-sending the tx. status/error
  // come from the verified `outcome` (KEEP-966), not the self-reported
  // result.success -- transactionHash/transactionLink are included whenever a
  // tx was actually broadcast (result.success), regardless of final outcome,
  // so a reconciliation-failed response still surfaces the hash to look up.
  const responseBody: ExecuteResponse = {
    executionId,
    status: outcome.status,
    ...(result.success
      ? {
          transactionHash: result.transactionHash,
          transactionLink: result.transactionLink,
        }
      : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
  };
  const disposition = dispositionForExecutionOutcome(outcome.status, result);
  return applyRateLimitHeaders(
    await recordIdempotentResponse(
      idem,
      NextResponse.json(responseBody, { status: HttpStatus.ACCEPTED }),
      disposition
    ),
    rateLimit
  );
}

/** Runs in an RPC collector so the execution row records its endpoints. */
export function POST(request: Request): Promise<NextResponse> {
  return runWithRpcAttribution(() => handlePost(request));
}
