import "server-only";
import { stepSigningWallet } from "@/lib/org-wallets/run-wallet";
import { broadcastTransactionHash } from "@/lib/web3/onchain-revert";

import { ethers } from "ethers";
import type { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { ErrorCategory, logUserError } from "@/lib/logging";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import { rpc, rpcScopeFromStep } from "@/lib/rpc/engine";
import { declaredErrorClass } from "@/lib/rpc/providers";
import { getErrorMessage } from "@/lib/utils";
import { resolveOrganizationContext } from "@/lib/web3/resolve-org-context";
import {
  applySlippageFloor,
  BPS_DENOMINATOR,
  DEFAULT_SLIPPAGE_BPS,
} from "@/lib/web3/slippage";
import {
  runPluginStep,
  type StepInput,
} from "@/lib/workflow/executor/step-handler";
import {
  buildSwapExactAmountInCall,
  signAndBroadcastTempoTx,
} from "./tempo-tx-core";
import {
  assertTempoChain,
  buildTempoTxLink,
  quoteTempoSwap,
  resolveTempoToken,
} from "./tempo-step-helpers";

const MAX_UINT128 = (BigInt(1) << BigInt(128)) - BigInt(1);

export type DexSwapInput = StepInput & {
  network: string;
  tokenInConfig: string | Record<string, unknown>;
  tokenOutConfig: string | Record<string, unknown>;
  amountIn: string;
  slippageBps?: string | number;
};

export type DexSwapResult =
  | {
      success: true;
      transactionHash: string;
      transactionLink: string;
      from: string;
      tokenIn: string;
      tokenOut: string;
      amountIn: string;
      quotedOut: string;
      minAmountOut: string;
      chainId: number;
    }
  | {
      success: false;
      error: string;
      transactionHash?: string;
      chainId?: number;
      broadcastAttempted?: boolean;
      errorClass?: ExecutionErrorType;
    };

function parseSlippageBps(raw: string | number | undefined): number | null {
  if (raw === undefined || raw === "") {
    return DEFAULT_SLIPPAGE_BPS;
  }
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(value) || value < 0 || value >= BPS_DENOMINATOR) {
    return null;
  }
  return Math.floor(value);
}

async function stepHandlerImpl(input: DexSwapInput): Promise<DexSwapResult> {
  const { network, tokenInConfig, tokenOutConfig, amountIn, _context } = input;

  let chainId: number;
  try {
    chainId = getChainIdFromNetwork(network);
    assertTempoChain(chainId);
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }

  if (!amountIn || amountIn.trim() === "") {
    return { success: false, error: "Amount is required" };
  }
  const slippageBps = parseSlippageBps(input.slippageBps);
  if (slippageBps === null) {
    return {
      success: false,
      error: "Slippage must be between 0 and 9999 basis points",
    };
  }

  if (!(_context?.executionId || _context?.organizationId)) {
    return {
      success: false,
      error: "Execution ID or organization ID is required",
    };
  }
  const orgCtx = await resolveOrganizationContext(
    _context,
    "[Tempo DEX Swap]",
    "dex-swap"
  );
  if (!orgCtx.success) {
    return orgCtx;
  }

  const rpcScope = rpcScopeFromStep(input, orgCtx.organizationId);
  let broadcastHash: string | undefined;

  try {
    const { manager: rpcManager } = await rpc.evm(rpcScope, chainId);
    const [tokenIn, tokenOut] = await Promise.all([
      resolveTempoToken(tokenInConfig, chainId, rpcManager),
      resolveTempoToken(tokenOutConfig, chainId, rpcManager),
    ]);
    if (tokenIn.address.toLowerCase() === tokenOut.address.toLowerCase()) {
      return {
        success: false,
        error: "tokenIn and tokenOut must be different tokens",
      };
    }

    const amountInRaw = ethers.parseUnits(amountIn, tokenIn.decimals);
    if (amountInRaw <= BigInt(0)) {
      return { success: false, error: "Amount must be greater than zero" };
    }
    if (amountInRaw > MAX_UINT128) {
      return {
        success: false,
        error: "Amount exceeds the uint128 limit supported by the DEX",
      };
    }

    const quotedOut = await quoteTempoSwap(
      rpcManager,
      tokenIn.address,
      tokenOut.address,
      amountInRaw
    );
    if (quotedOut <= BigInt(0)) {
      return {
        success: false,
        error: `No DEX liquidity for ${tokenIn.symbol} to ${tokenOut.symbol}`,
      };
    }
    const minAmountOut = applySlippageFloor(quotedOut, slippageBps);

    const call = buildSwapExactAmountInCall(
      tokenIn.address,
      tokenOut.address,
      amountInRaw,
      minAmountOut
    );
    const runWallet = await stepSigningWallet(
      _context ?? {},
      orgCtx.organizationId,
      chainId
    );
    if (!runWallet.ok) {
      return { success: false, error: runWallet.message };
    }
    const { hash, from } = await signAndBroadcastTempoTx({
      wallet: runWallet.wallet,
      organizationId: orgCtx.organizationId,
      rpcScope,
      chainId,
      calls: [call],
      feeToken: tokenIn.address,
      executionId: _context?.executionId,
    });

    broadcastHash = hash;
    const transactionLink = await buildTempoTxLink(chainId, hash);
    return {
      success: true,
      transactionHash: hash,
      transactionLink,
      from,
      tokenIn: tokenIn.symbol,
      tokenOut: tokenOut.symbol,
      amountIn,
      quotedOut: ethers.formatUnits(quotedOut, tokenOut.decimals),
      minAmountOut: ethers.formatUnits(minAmountOut, tokenOut.decimals),
      chainId,
    };
  } catch (error) {
    logUserError(
      ErrorCategory.TRANSACTION,
      "[Tempo DEX Swap] dex-swap failed",
      error,
      { plugin_name: "tempo", action_name: "dex-swap" }
    );
    const transactionHash = broadcastHash ?? broadcastTransactionHash(error);
    return {
      success: false,
      error: getErrorMessage(error),
      ...declaredErrorClass(error),
      broadcastAttempted: transactionHash ? true : false,
      ...(transactionHash ? { transactionHash, chainId } : {}),
    };
  }
}

async function stepHandler(input: DexSwapInput): Promise<DexSwapResult> {
  const result = await stepHandlerImpl(input);
  if (result.success || result.broadcastAttempted !== undefined) {
    return result;
  }
  return { ...result, broadcastAttempted: false };
}

export async function dexSwapStep(input: DexSwapInput): Promise<DexSwapResult> {
  "use step";

  return runPluginStep(
    { pluginName: "tempo", actionName: "dex-swap" },
    input,
    stepHandler
  );
}

dexSwapStep.maxRetries = 0;

export const _integrationType = "tempo";
