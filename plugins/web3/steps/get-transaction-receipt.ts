import "server-only";

import type { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { ErrorCategory, logUserError } from "@/lib/logging";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import { getRpcProvider } from "@/lib/rpc/provider-factory";
import { declaredErrorClass, type RpcProviderManager } from "@/lib/rpc/providers";
import { getErrorMessage } from "@/lib/utils";
import { resolveExplorerLink } from "@/lib/web3/explorer-link";
import {
  evmOnlyGuard,
  validateChainTxHash,
} from "@/lib/web3/validate-chain-address";
import { getRpcPreferenceUserId } from "@/lib/workflow/executor/helpers";
import {
  runPluginStep,
  type StepInput,
} from "@/lib/workflow/executor/step-handler";
import {
  decodeReceiptLogs,
  fetchReceiptWithRetry,
  groupEventsByName,
  matchesAddressFilter,
  matchesEventFilter,
  type ReceiptLog,
} from "./get-transaction-receipt-core";
import {
  type ReceiptSettingsInput,
  readReceiptSettings,
} from "./get-transaction-receipt-settings";
import {
  applyReadFailOnError,
  type ReadDestinationFailure,
  type ReadFailOnErrorInput,
} from "./read-fail-on-error-core";

const LOG_LABELS = {
  plugin_name: "web3",
  action_name: "get-transaction-receipt",
};

type ReceiptFields = {
  // Not transactionHash: that name marks a transaction this run sent.
  hash: string | null;
  status: "success" | "reverted" | null;
  blockNumber: number | null;
  blockHash: string | null;
  transactionIndex: number | null;
  from: string | null;
  to: string | null;
  contractAddress: string | null;
  gasUsed: string | null;
  effectiveGasPrice: string | null;
  fee: string | null;
  logCount: number | null;
  truncated: boolean | null;
  logs: ReceiptLog[];
  eventsByName: Record<string, number[]>;
};

type GetTransactionReceiptResult =
  | (ReceiptFields & { success: true; error?: string })
  | (ReadDestinationFailure & {
      success: false;
      error: string;
      errorClass?: ExecutionErrorType;
    });

const SOFT_RECEIPT_FIELDS: ReceiptFields = {
  hash: null,
  status: null,
  blockNumber: null,
  blockHash: null,
  transactionIndex: null,
  from: null,
  to: null,
  contractAddress: null,
  gasUsed: null,
  effectiveGasPrice: null,
  fee: null,
  logCount: null,
  truncated: null,
  logs: [],
  eventsByName: {},
};

export type GetTransactionReceiptInput = StepInput &
  ReadFailOnErrorInput &
  ReceiptSettingsInput & {
    network: string;
    transactionHash: string;
  };

async function stepHandler(
  input: GetTransactionReceiptInput
): Promise<GetTransactionReceiptResult> {
  const { network, _context } = input;
  const hash = input.transactionHash?.trim() ?? "";

  let chainId: number;
  try {
    chainId = getChainIdFromNetwork(network);
  } catch (error) {
    logUserError(
      ErrorCategory.VALIDATION,
      "[Get Transaction Receipt] Failed to resolve network:",
      error,
      LOG_LABELS
    );
    return {
      success: false,
      destinationError: true,
      error: getErrorMessage(error),
    };
  }

  const evmOnlyResult = evmOnlyGuard(chainId);
  if (evmOnlyResult) {
    return { ...evmOnlyResult, destinationError: true };
  }

  if (!validateChainTxHash(hash, chainId)) {
    return {
      success: false,
      destinationError: true,
      error: hash
        ? `Invalid transaction hash format: ${hash}`
        : "Transaction hash is required",
    };
  }

  const settings = readReceiptSettings(input);
  if (!settings.success) {
    return { success: false, error: settings.error };
  }
  const { filters, maxLogs } = settings.value;

  const userId = await getRpcPreferenceUserId(_context?.executionId);

  let rpcManager: RpcProviderManager;
  try {
    rpcManager = await getRpcProvider({ chainId, userId });
  } catch (error) {
    logUserError(
      ErrorCategory.VALIDATION,
      "[Get Transaction Receipt] Failed to resolve RPC config:",
      error,
      { ...LOG_LABELS, chain_id: String(chainId) }
    );
    return {
      success: false,
      destinationError: true,
      error: getErrorMessage(error),
    };
  }

  let receipt: Awaited<ReturnType<typeof fetchReceiptWithRetry>>;
  try {
    receipt = await fetchReceiptWithRetry(rpcManager, hash);
  } catch (error) {
    logUserError(
      ErrorCategory.NETWORK_RPC,
      "[Get Transaction Receipt] Failed to read receipt:",
      error,
      { ...LOG_LABELS, chain_id: String(chainId) }
    );
    return {
      success: false,
      error: `Failed to fetch transaction receipt: ${getErrorMessage(error)}`,
      ...declaredErrorClass(error),
    };
  }

  if (!receipt) {
    return {
      success: false,
      error: `Transaction receipt not found: ${hash}. The transaction may be pending or on another network.`,
    };
  }

  const reverted = receipt.status === 0;
  const candidates = reverted
    ? []
    : receipt.logs.filter((log) => matchesAddressFilter(log, filters));
  const decoded = await decodeReceiptLogs(candidates, {
    network,
    userAbis: settings.value.userAbis,
    lookUpUnknown: settings.value.lookUpUnknown,
  });
  const matched = decoded.filter((log) => matchesEventFilter(log, filters));
  const logs = matched.slice(0, maxLogs);

  return {
    success: true,
    hash: receipt.hash,
    status: reverted ? "reverted" : "success",
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    transactionIndex: receipt.index,
    from: receipt.from,
    to: receipt.to,
    contractAddress: receipt.contractAddress,
    gasUsed: receipt.gasUsed.toString(),
    effectiveGasPrice: receipt.gasPrice.toString(),
    fee: receipt.fee.toString(),
    logCount: matched.length,
    truncated: matched.length > logs.length,
    logs,
    eventsByName: groupEventsByName(logs),
  };
}

/**
 * Get Transaction Receipt Step
 * Reads a transaction's receipt via eth_getTransactionReceipt and returns its
 * status, gas and every log, decoded where a known ABI or signature matches.
 */
export async function getTransactionReceiptStep(
  input: GetTransactionReceiptInput
): Promise<GetTransactionReceiptResult> {
  "use step";

  const transactionLink = await resolveExplorerLink(
    input.network,
    input.transactionHash,
    "transaction"
  );
  const enrichedInput: GetTransactionReceiptInput & {
    transactionLink?: string;
  } = transactionLink ? { ...input, transactionLink } : input;

  return runPluginStep(
    { pluginName: "web3", actionName: "get-transaction-receipt" },
    enrichedInput,
    async () =>
      applyReadFailOnError(
        await stepHandler(input),
        input.failOnError,
        SOFT_RECEIPT_FIELDS
      )
  );
}

getTransactionReceiptStep.maxRetries = 0;

export const _integrationType = "web3";
