import "server-only";
import { stepSigningWallet } from "@/lib/org-wallets/run-wallet";
import { broadcastTransactionHash } from "@/lib/web3/onchain-revert";

import { ethers } from "ethers";
import type { Hex } from "viem";
import type { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { ErrorCategory, logUserError } from "@/lib/logging";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import { rpc, rpcScopeFromStep } from "@/lib/rpc/engine";
import { declaredErrorClass } from "@/lib/rpc/providers";
import { getErrorMessage } from "@/lib/utils";
import { resolveOrganizationContext } from "@/lib/web3/resolve-org-context";
import {
  runPluginStep,
  type StepInput,
} from "@/lib/workflow/executor/step-handler";
import {
  buildTransferWithMemoCall,
  normalizeMemo,
  signAndBroadcastTempoTx,
} from "./tempo-tx-core";
import {
  assertTempoChain,
  buildTempoTxLink,
  parseTimestamp,
  resolveTempoToken,
} from "./tempo-step-helpers";

// Optional native on-chain expiry: when set, the transfer can no longer settle
// after this instant. A window closing inside this buffer is rejected up front,
// since it could lapse before the tx is signed and included.
const MIN_INCLUSION_BUFFER_SEC = 60;

export type TransferWithMemoInput = StepInput & {
  network: string;
  tokenConfig: string | Record<string, unknown>;
  amount: string;
  recipientAddress: string;
  memo?: string;
  validBefore?: string;
};

export type TransferWithMemoResult =
  | {
      success: true;
      transactionHash: string;
      transactionLink: string;
      from: string;
      to: string;
      amount: string;
      memo: string;
      validBefore: number | null;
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

async function stepHandlerImpl(input: TransferWithMemoInput): Promise<TransferWithMemoResult> {
  const { network, tokenConfig, amount, recipientAddress, memo, _context } =
    input;

  let chainId: number;
  try {
    chainId = getChainIdFromNetwork(network);
    assertTempoChain(chainId);
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }

  if (!ethers.isAddress(recipientAddress)) {
    return {
      success: false,
      error: `Invalid recipient address: ${recipientAddress}`,
    };
  }
  if (!amount || amount.trim() === "") {
    return { success: false, error: "Amount is required" };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  let validBeforeSec: number | undefined;
  try {
    validBeforeSec = parseTimestamp(input.validBefore, nowSec);
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
  if (
    validBeforeSec !== undefined &&
    validBeforeSec < nowSec + MIN_INCLUSION_BUFFER_SEC
  ) {
    return {
      success: false,
      error:
        "The expiry is too soon: 'expire if not settled by' must be at least 60 seconds ahead so the transfer can settle before it lapses.",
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
    "[Tempo Transfer]",
    "transfer-with-memo"
  );
  if (!orgCtx.success) {
    return orgCtx;
  }

  const rpcScope = rpcScopeFromStep(input, orgCtx.organizationId);
  let broadcastHash: string | undefined;

  try {
    const { manager: rpcManager } = await rpc.evm(rpcScope, chainId);
    const token = await resolveTempoToken(tokenConfig, chainId, rpcManager);
    const amountRaw = ethers.parseUnits(amount, token.decimals);
    const recipient = ethers.getAddress(recipientAddress) as Hex;
    const memoBytes = normalizeMemo(memo);

    const call = buildTransferWithMemoCall(
      token.address,
      recipient,
      amountRaw,
      memoBytes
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
      feeToken: token.address,
      validBefore: validBeforeSec,
      executionId: _context?.executionId,
    });

    broadcastHash = hash;
    const transactionLink = await buildTempoTxLink(chainId, hash);
    return {
      success: true,
      transactionHash: hash,
      transactionLink,
      from,
      to: recipient,
      amount,
      memo: memoBytes,
      validBefore: validBeforeSec ?? null,
      chainId,
    };
  } catch (error) {
    logUserError(
      ErrorCategory.TRANSACTION,
      "[Tempo Transfer] transfer-with-memo failed",
      error,
      { plugin_name: "tempo", action_name: "transfer-with-memo" }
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

async function stepHandler(input: TransferWithMemoInput): Promise<TransferWithMemoResult> {
  const result = await stepHandlerImpl(input);
  if (result.success || result.broadcastAttempted !== undefined) {
    return result;
  }
  return { ...result, broadcastAttempted: false };
}

export async function transferWithMemoStep(
  input: TransferWithMemoInput
): Promise<TransferWithMemoResult> {
  "use step";

  return runPluginStep(
    { pluginName: "tempo", actionName: "transfer-with-memo" },
    input,
    stepHandler
  );
}

transferWithMemoStep.maxRetries = 0;

export const _integrationType = "tempo";
