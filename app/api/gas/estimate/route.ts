import { ethers } from "ethers";
import { NextResponse } from "next/server";
import { normalizeAbiEntries } from "@/lib/abi/normalize";
import {
  type AbiItem,
  describeAmbiguousKey,
  resolveAbiFunction,
} from "@/lib/abi/utils";
import { apiError } from "@/lib/api-error";
import ERC20_ABI from "@/lib/contracts/abis/erc20.json";
import { MULTICALL3_ABI, MULTICALL3_ADDRESS } from "@/lib/contracts/multicall3";
import { userOrSystemErrorClass } from "@/lib/errors/classify";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { SCOPE_MCP_READ } from "@/lib/mcp/oauth-scopes";
import { resolveOrganizationId } from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { RpcRouteError, rpcScopeForOrganization } from "@/lib/rpc/engine";
import type { RpcScope } from "@/lib/rpc/engine/types";
import {
  type RpcProviderManager,
  rpcRelayErrorClass,
} from "@/lib/rpc/providers";
import { readRpcFor } from "@/lib/rpc/read-provider";
import { getSendRpcProvider } from "@/lib/rpc/send-provider";
import {
  senderNotChosenFailure,
  web3ConnectionFailure,
} from "@/lib/safe/sender-not-chosen";
import { resolveSignerForNode, SIGNER_MODE } from "@/lib/safe/signer-resolver";
import { getErrorMessage } from "@/lib/utils";
import { getChainGasDefaults } from "@/lib/web3/gas-defaults";
import { SEND_MODE, unsupportedSendMode } from "@/lib/web3/send-mode";
import { getOrganizationWalletAddress } from "@/lib/web3/wallet-helpers";
import { hasTemplateToken } from "@/lib/workflow/template-ref";
import {
  signerWeb3Connection,
  stepNeedsSender,
} from "@/lib/workflow/web3-connection";
import { buildCallsWithMeta } from "@/plugins/web3/steps/batch-write-contract-core";

type EstimateConfig = {
  contractAddress?: string;
  abi?: string;
  abiFunction?: string;
  functionArgs?: string;
  recipientAddress?: string;
  amount?: string;
  tokenConfig?: unknown;
  calls?: string | unknown[];
  isolateCallFailures?: string | boolean;
  web3Connection?: string;
  sendMode?: unknown;
  usePrivateMempool?: unknown;
};

type ActionSlug =
  | "write-contract"
  | "transfer-funds"
  | "transfer-token"
  | "batch-write-contract";

const VALID_SLUGS: ActionSlug[] = [
  "write-contract",
  "transfer-funds",
  "transfer-token",
  "batch-write-contract",
];

function hasTemplateRefs(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  return hasTemplateToken(value);
}

function badRequest(error: string): NextResponse {
  return NextResponse.json({ error }, { status: 400 });
}

/**
 * Estimate gas for a native token transfer
 */
function estimateTransferFunds(
  config: EstimateConfig,
  provider: ethers.JsonRpcProvider,
  walletAddress: string
): Promise<NextResponse | bigint> | NextResponse {
  if (!config.recipientAddress) {
    return badRequest(
      "recipientAddress is required for transfer-funds estimation"
    );
  }
  if (!ethers.isAddress(config.recipientAddress)) {
    return badRequest(`Invalid recipient address: ${config.recipientAddress}`);
  }

  return provider.estimateGas({
    from: walletAddress,
    to: config.recipientAddress,
    value: config.amount ? ethers.parseEther(config.amount) : BigInt(0),
  });
}

/**
 * Parse token address from tokenConfig object
 */
function parseTokenAddress(tokenConfig: unknown): string | undefined {
  if (!tokenConfig) {
    return;
  }
  try {
    const parsed =
      typeof tokenConfig === "string"
        ? (JSON.parse(tokenConfig) as Record<string, unknown>)
        : (tokenConfig as Record<string, unknown>);
    if (parsed.customToken && typeof parsed.customToken === "object") {
      return (parsed.customToken as Record<string, string>).address;
    }
  } catch {
    // Not parseable
  }
  return;
}

type TransferToken = { address: string; decimals: number };

/** The token a transfer-token estimate moves; its decimals come from the public RPC. */
async function readTransferToken(
  config: EstimateConfig,
  rpcManager: RpcProviderManager,
  chainId: number,
  scope: RpcScope
): Promise<TransferToken | NextResponse> {
  if (!config.recipientAddress) {
    return badRequest(
      "recipientAddress is required for transfer-token estimation"
    );
  }
  const address = parseTokenAddress(config.tokenConfig);
  if (!(address && ethers.isAddress(address))) {
    return badRequest(
      "Valid token address is required for transfer-token estimation"
    );
  }
  const readRpc = await readRpcFor(rpcManager, { chainId, scope });
  const decimals = await readRpc.executeWithFailover(async (provider) =>
    Number(await new ethers.Contract(address, ERC20_ABI, provider).decimals())
  );
  return { address, decimals };
}

/**
 * Estimate gas for an ERC20 token transfer
 */
function estimateTransferToken(
  config: EstimateConfig,
  provider: ethers.JsonRpcProvider,
  walletAddress: string,
  token: TransferToken
): Promise<bigint> {
  const tokenContract = new ethers.Contract(token.address, ERC20_ABI, provider);
  const amountRaw = config.amount
    ? ethers.parseUnits(config.amount, token.decimals)
    : BigInt(0);

  return tokenContract.transfer.estimateGas(
    config.recipientAddress,
    amountRaw,
    { from: walletAddress }
  );
}

/**
 * Estimate gas for a contract write call
 */
function estimateWriteContract(
  config: EstimateConfig,
  provider: ethers.JsonRpcProvider,
  walletAddress: string
): Promise<bigint> | NextResponse {
  if (!(config.contractAddress && config.abi && config.abiFunction)) {
    return badRequest(
      "contractAddress, abi, and abiFunction are required for write-contract estimation"
    );
  }
  if (!ethers.isAddress(config.contractAddress)) {
    return badRequest(`Invalid contract address: ${config.contractAddress}`);
  }

  let parsedAbi: ethers.InterfaceAbi;
  try {
    parsedAbi = JSON.parse(config.abi) as ethers.InterfaceAbi;
  } catch {
    return badRequest("Invalid ABI JSON");
  }

  if (!Array.isArray(parsedAbi)) {
    return badRequest("ABI must be a JSON array");
  }
  // ethers also accepts human-readable fragments in the array; the resolver
  // needs them as objects.
  parsedAbi = normalizeAbiEntries(parsedAbi) as ethers.InterfaceAbi;
  const resolution = resolveAbiFunction(
    parsedAbi as AbiItem[],
    config.abiFunction
  );
  if (resolution.status === "ambiguous") {
    return badRequest(
      describeAmbiguousKey(config.abiFunction, resolution.candidates)
    );
  }
  if (resolution.status !== "found") {
    return badRequest(`Function '${config.abiFunction}' not found in ABI`);
  }

  let args: unknown[] = [];
  if (config.functionArgs && config.functionArgs.trim() !== "") {
    try {
      args = JSON.parse(config.functionArgs) as unknown[];
    } catch {
      return badRequest("Invalid function arguments JSON");
    }
  }

  const contract = new ethers.Contract(
    config.contractAddress,
    parsedAbi,
    provider
  );

  // Use getFunction() so ABI names that collide with BaseContract built-ins
  // (e.g. getAddress, attach, connect, queryFilter) resolve to the ABI fragment
  // instead of the inherited method (which lacks `.estimateGas`).
  let fn: ethers.BaseContractMethod;
  try {
    fn = contract.getFunction(resolution.canonicalKey);
  } catch {
    return badRequest(`Invalid ABI function '${config.abiFunction}'`);
  }

  return fn.estimateGas(...args, { from: walletAddress });
}

/**
 * Estimate gas for a batch write via Multicall3's aggregate3. Builds the
 * exact same CallWithMeta[] the step would broadcast (reusing
 * buildCallsWithMeta from batch-write-contract-core.ts) and estimates gas
 * for the aggregate3 call itself, since a batch has no single
 * contractAddress/abiFunction to estimate against the way write-contract
 * does.
 *
 * The EOA-only gate (batchSignerRefusal) runs before this, outside the RPC
 * failover loop.
 */
async function estimateBatchWriteContract(
  config: EstimateConfig,
  provider: ethers.JsonRpcProvider,
  walletAddress: string
): Promise<bigint | NextResponse> {
  if (!config.calls) {
    return badRequest("calls is required for batch-write-contract estimation");
  }

  const { calls: callsWithMeta, error } = buildCallsWithMeta({
    calls: config.calls,
    isolateCallFailures: config.isolateCallFailures,
  });
  if (error) {
    return badRequest(error);
  }

  const call3Array = callsWithMeta.map(
    ({ target, allowFailure, callData }) => ({
      target,
      allowFailure,
      callData,
    })
  );

  const multicall = new ethers.Contract(
    MULTICALL3_ADDRESS,
    MULTICALL3_ABI,
    provider
  );

  return await multicall.aggregate3.estimateGas(call3Array, {
    from: walletAddress,
  });
}

/**
 * batchWriteContractCore's EOA-only gate, so a Safe org gets no gas number for
 * a run that fails; a sender lookup failure the user can fix is a 400.
 */
async function batchSignerRefusal(
  config: EstimateConfig,
  organizationId: string,
  chainId: number
): Promise<NextResponse | null> {
  let signerMode: Awaited<ReturnType<typeof resolveSignerForNode>>;
  try {
    signerMode = await resolveSignerForNode({
      organizationId,
      chainId,
      // A no-sender mark is inert on Batch: resolved as unset.
      web3Connection: signerWeb3Connection(
        "web3/batch-write-contract",
        config.web3Connection
      ),
    });
  } catch (error) {
    // A sender this step cannot use is a 400; a fault goes to the 500 path.
    const failure = web3ConnectionFailure(error, userOrSystemErrorClass);
    if (failure.errorClass !== ExecutionErrorType.USER) {
      throw error;
    }
    return badRequest(failure.error);
  }
  if (signerMode.kind !== SIGNER_MODE.EOA) {
    return badRequest(
      "Batch Write Contract sends every call from your EOA, but this step resolves to a Safe. Pick EOA in its Web3 Connection, or use Write Contract steps to send from the Safe."
    );
  }
  return null;
}

/**
 * Validate common request fields and return parsed values
 */
async function validateRequest(request: Request): Promise<
  | NextResponse
  | {
      chainId: number;
      actionSlug: ActionSlug;
      config: EstimateConfig;
      activeOrgId: string;
    }
> {
  const authCtx = await resolveOrganizationId(request);
  if ("error" in authCtx) {
    return NextResponse.json(
      { error: authCtx.error },
      { status: authCtx.status }
    );
  }

  const scopeError = requireScope(authCtx.scope, SCOPE_MCP_READ, {
    credentialType: authCtx.authMethod,
  });
  if (scopeError) {
    return scopeError;
  }

  const activeOrgId = authCtx.organizationId;

  const body = (await request.json().catch(() => ({}))) as Partial<{
    chainId: number;
    actionSlug: ActionSlug;
    config: EstimateConfig;
  }>;

  const { chainId: rawChainId, actionSlug, config } = body;

  if (!(rawChainId && actionSlug && config)) {
    return badRequest("chainId, actionSlug, and config are required");
  }

  if (!VALID_SLUGS.includes(actionSlug)) {
    return badRequest(
      `Invalid actionSlug. Must be one of: ${VALID_SLUGS.join(", ")}`
    );
  }

  const configValues = [
    config.contractAddress,
    config.abi,
    config.abiFunction,
    config.functionArgs,
    config.recipientAddress,
    config.amount,
    // isolateCallFailures is string | boolean | undefined; only the string
    // form (what the workflow UI sends) can carry a template reference.
    typeof config.isolateCallFailures === "string"
      ? config.isolateCallFailures
      : undefined,
  ];
  if (
    configValues.some(hasTemplateRefs) ||
    hasTemplateRefs(JSON.stringify(config.calls))
  ) {
    return badRequest(
      "Cannot estimate gas with template references ({{...}}). Provide literal values."
    );
  }

  const chainId = Number(rawChainId);
  if (Number.isNaN(chainId)) {
    return badRequest("Invalid chainId");
  }

  return { chainId, actionSlug, config, activeOrgId };
}

/**
 * POST /api/gas/estimate
 *
 * Returns a gas estimate for a given action configuration.
 * Requires authenticated session (uses org wallet address as `from`).
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const validated = await validateRequest(request);
    if (validated instanceof NextResponse) {
      return validated;
    }

    const { chainId, actionSlug, config, activeOrgId } = validated;

    let walletAddress: string;
    try {
      walletAddress = await getOrganizationWalletAddress(activeOrgId);
    } catch {
      return badRequest("No wallet configured. Create a wallet first.");
    }

    // A step with no sender is refused at run, so it gets no gas number.
    if (
      stepNeedsSender({
        ...config,
        actionType: `web3/${actionSlug}`,
        network: String(chainId),
      })
    ) {
      return badRequest(senderNotChosenFailure().error);
    }

    // The signer needs no provider, so it is checked before the failover loop.
    if (actionSlug === "batch-write-contract") {
      const refusal = await batchSignerRefusal(config, activeOrgId, chainId);
      if (refusal) {
        return refusal;
      }
    }

    // Through the private relay the calldata goes to the relay, as the send
    // will; only the token's decimals are read from the public RPC.
    const scope = rpcScopeForOrganization(activeOrgId);
    let rpcManager: RpcProviderManager;
    try {
      ({ rpcManager } = await getSendRpcProvider(config, {
        chainId,
        scope,
        relayRefusal: unsupportedSendMode(
          `web3/${actionSlug}`,
          SEND_MODE.PRIVATE_RELAY
        ),
        // A bundle's gas is estimated like a normal send's.
        allowBundle: actionSlug === "write-contract",
      }));
    } catch (error) {
      if (rpcRelayErrorClass(error) === ExecutionErrorType.USER) {
        return badRequest(getErrorMessage(error));
      }
      throw error;
    }
    // Read before the send manager's failover, so a public RPC failure is
    // never counted against (or retried with) the relay.
    const token =
      actionSlug === "transfer-token"
        ? await readTransferToken(config, rpcManager, chainId, scope)
        : undefined;
    if (token instanceof NextResponse) {
      return token;
    }

    const result = await rpcManager.executeWithFailover(async (provider) => {
      if (token) {
        return await estimateTransferToken(
          config,
          provider,
          walletAddress,
          token
        );
      }
      switch (actionSlug) {
        case "transfer-funds":
          return await estimateTransferFunds(config, provider, walletAddress);
        case "write-contract":
          return await estimateWriteContract(config, provider, walletAddress);
        case "batch-write-contract":
          return await estimateBatchWriteContract(
            config,
            provider,
            walletAddress
          );
        default:
          return badRequest(`Unsupported action: ${actionSlug as string}`);
      }
    });

    // If the estimator returned a NextResponse, it's an error
    if (result instanceof NextResponse) {
      return result;
    }

    const chainDefaults = getChainGasDefaults(chainId);

    return NextResponse.json({
      estimatedGas: result.toString(),
      chainDefaults: {
        multiplier: chainDefaults.multiplier,
      },
    });
  } catch (error) {
    if (error instanceof RpcRouteError) {
      return apiError(error, "Failed to estimate gas", 400);
    }
    return apiError(error, "Failed to estimate gas");
  }
}
