/**
 * Core approve-token logic shared between web3 approve-token step and direct execution API.
 *
 * IMPORTANT: This file must NOT contain "use step" or be a step file.
 * It exists so that multiple callers can reuse approval logic without
 * exporting functions from "use step" files (which breaks the workflow bundler).
 */
import "server-only";
import { broadcastAttemptedOf } from "@/lib/web3/pre-send";
import {
  type SendReport,
  type SendRoute,
  sendReportFields,
} from "@/lib/web3/submit-signed";
import { isSponsoredTxRevertError } from "@/lib/web3/turnkey-revert";

import { eq } from "drizzle-orm";
import { ethers } from "ethers";
import { checkStablecoinContractCall } from "@/lib/execute/stablecoin-cap";
import ERC20_ABI from "@/lib/contracts/abis/erc20.json";
import { db } from "@/lib/db";
import { explorerConfigs, workflowExecutions } from "@/lib/db/schema";
import { getTransactionUrl } from "@/lib/explorer";
import { ErrorCategory, logUserError } from "@/lib/logging";
import { refuseSponsoredSpend } from "@/lib/org-wallets/preflight";
import {
  initializeWalletSigner,
} from "@/lib/web3/wallet-helpers";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import {
  type EvmRpcClient,
  isOrgSettingRouteError,
  rpc,
  RPC_SELECTION_CONFIG_KEY,
  RpcPurpose,
  rpcScopeFromStep,
} from "@/lib/rpc/engine";
import { declaredErrorClass, rpcRelayErrorClass } from "@/lib/rpc/providers";
import { resolveWriteRpc } from "@/lib/rpc/send-provider";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { getErrorMessage } from "@/lib/utils";
import { generateId } from "@/lib/utils/id";
import {
  executeContractCallAsRole,
  executeContractCallAsSafe,
} from "@/lib/safe/execute-as-safe";
import { web3ConnectionFailure } from "@/lib/safe/sender-not-chosen";
import { SIGNER_MODE } from "@/lib/safe/signer-resolver";
import { walletForSpend } from "@/lib/org-wallets/fallback";
import {
  resolveStepSigner,
  type StepSignerResult,
} from "@/lib/org-wallets/run-wallet";
import {
  preflightGasBalance,
  resolveFundingHolder,
} from "@/lib/web3/gas-preflight";
import { getChainAdapter } from "@/lib/web3/chain-adapter";
import {
  classifyRevert,
  formatContractError,
  type RevertKind,
} from "@/lib/web3/decode-revert-error";
import { resolveGasLimitOverrides } from "@/lib/web3/gas-defaults";
import { resolveOrganizationContext } from "@/lib/web3/resolve-org-context";
import {
  broadcastTransactionHash,
  isOnChainPendingError,
} from "@/lib/web3/onchain-revert";
import { resolveSponsoredSendError } from "@/lib/web3/sponsored-send-error";
import { executeSponsoredContractTransaction } from "@/lib/web3/sponsored-transaction-manager";
import type { ExecutedCall } from "@/lib/web3/trace-decode";
import { traceExecutedCall } from "@/lib/web3/trace-executed-call";
import { shouldTrySponsorship } from "@/lib/web3/sponsorship-eligibility";
import {
  type TransactionContext,
  withNonceSession,
} from "@/lib/web3/transaction-manager";
import { isMinedSend, type MinedSend, minedSend } from "@/lib/web3/mined-send";
import {
  convertAmountForWrite,
  resolveForWrite,
} from "@/lib/web3/ui-multiplier";
import { parseTokenAddress } from "./transfer-token-core";

// ERC-20 function this step calls, as named in ERC20_ABI.
const APPROVE_FUNCTION = "approve";

export type ApproveTokenCoreInput = {
  network: string;
  tokenConfig: string | Record<string, unknown>;
  spenderAddress: string;
  amount: string;
  gasLimitMultiplier?: string;
  tokenAddress?: string;
  // Per-node "Sponsor gas" toggle. Defaults on; false skips the gas-sponsored
  // route outright so the transaction is signed and paid for by the org's own
  // wallet. Resolved through resolveSponsorGas so an unset value stays on.
  sponsorGas?: boolean;
  // "Send as" and the old flag (any stored value), read by relayUseOf in
  // getSendRpcProvider. A step that asks for the relay is never sponsored.
  sendMode?: string;
  usePrivateMempool?: unknown;
  // false: a relay failure other than a revert is retried on the public RPC, and
  // sendMode "private-relay" on a chain without a relay sends publicly.
  strict?: boolean;
  // Per-node Web3 Connection field. See parseWeb3Connection in
  // lib/safe/signer-resolver.ts. Missing -> "default" -> org-policy resolver.
  web3Connection?: string;
  [RPC_SELECTION_CONFIG_KEY]?: string;
  _context?: {
    executionId?: string;
    organizationId?: string;
    // Populated directly by the workflow executor's StepContext on every
    // real workflow execution (see executor.workflow.ts). When present,
    // skip the DB lookup below entirely; it exists only as a fallback for
    // callers that supply executionId without it.
    workflowId?: string;
  };
};

export type ApproveTokenResult =
  | {
      success: true;
      transactionHash: string;
      // Chain the transaction was broadcast on, required for independent
      // on-chain receipt verification at execution finalize time.
      chainId: number;
      transactionLink: string;
      gasUsed: string;
      gasUsedUnits: string;
      effectiveGasPrice: string;
      approvedAmount: string;
      spender: string;
      symbol: string;
      sponsored?: boolean;
      // Where the transaction was broadcast, and whether a receipt came back.
      route?: SendRoute;
      included?: boolean;
      // Normalized view of the call that actually executed, recovered by tracing
      // the transaction. Lets sponsored sends report the same shape as direct
      // ones. Omitted when the RPC cannot trace the transaction.
      executedCall?: ExecutedCall;
    }
  | {
      success: false;
      error: string;
      /**
       * Structured classification of the revert when one was emitted.
       * Omitted when the failure is pre-flight (validation, RPC) or when
       * the revert payload was empty / unrecognised.
       */
      rejection?: RevertKind;
      // Authoritative fault domain when the failure site knows it: the
      // private-mempool relay never answered, and we do not run that node.
      errorClass?: ExecutionErrorType;
      // Set only when a transaction reached the chain and failed
      // there, so the finalizer can persist a receipt for the failure. Absent
      // on pre-broadcast failures, where no transaction exists.
      transactionHash?: string;
      chainId?: number;
      // True when the terminal failure came from the gas-sponsored path, so
      // the finalizer can report the route accurately on a failed execution.
      sponsored?: boolean;
      broadcastAttempted?: boolean;
      // Absent before broadcast. included is true for an on-chain revert.
      route?: SendRoute;
      included?: boolean;
    };

/**
 * Core approve token logic
 *
 * Calls ERC20 approve(spender, amount) on the selected token contract.
 * Supports human-readable amounts (converted via decimals) and "max" for unlimited approval.
 * When _context.organizationId is provided, skips workflowExecutions lookup.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Token approval handler with comprehensive validation and error handling
async function approveTokenCoreImpl(
  input: ApproveTokenCoreInput
): Promise<ApproveTokenResult> {
  const {
    network,
    spenderAddress,
    amount,
    gasLimitMultiplier,
    sponsorGas,
    web3Connection,
    _context,
  } = input;

  const { multiplierOverride, gasLimitOverride } =
    resolveGasLimitOverrides(gasLimitMultiplier);

  // Get chain ID first (needed for token config parsing)
  let chainId: number;
  try {
    chainId = getChainIdFromNetwork(network);
  } catch (error) {
    logUserError(
      ErrorCategory.VALIDATION,
      "[Approve Token] Failed to resolve network",
      error,
      { plugin_name: "web3", action_name: "approve-token" }
    );
    return { success: false, error: getErrorMessage(error) };
  }

  // Parse token address from config
  const tokenAddress = await parseTokenAddress(input, chainId);

  // Validate token address
  if (!(tokenAddress && ethers.isAddress(tokenAddress))) {
    return {
      success: false,
      error: tokenAddress
        ? `Invalid token address: ${tokenAddress}`
        : "No token selected",
    };
  }

  // Validate spender address
  if (!ethers.isAddress(spenderAddress)) {
    return {
      success: false,
      error: `Invalid spender address: ${spenderAddress}`,
    };
  }

  // Validate amount
  if (!amount || amount.trim() === "") {
    return { success: false, error: "Amount is required" };
  }

  // Resolve organization context
  if (!(_context?.executionId || _context?.organizationId)) {
    return {
      success: false,
      error: "Execution ID or organization ID is required",
    };
  }

  const orgCtx = await resolveOrganizationContext(
    _context,
    "[Approve Token]",
    "approve-token"
  );
  if (!orgCtx.success) {
    return orgCtx;
  }

  const { organizationId } = orgCtx;
  const rpcScope = rpcScopeFromStep(input, organizationId);

  const resolved = await resolveWriteRpc(input, {
    chainId,
    scope: rpcScope,
    log: { tag: "[Approve Token]", action: "approve-token" },
    withReadRpc: true,
  });
  if (!resolved.ok) {
    return { success: false, ...resolved.failure };
  }
  const { rpcManager, rpcClient, readRpc, rpcUrl, relayRequested: usePrivateMempool } =
    resolved.rpc;

  // Decide whether to route this write through the org's Safe on this chain.
  // The run's wallet signs, unless the step sends from a Safe (the primary's).
  let stepSigner: StepSignerResult;
  try {
    stepSigner = await resolveStepSigner({
      context: _context,
      organizationId,
      chainId,
      web3Connection,
    });
  } catch (error) {
    return web3ConnectionFailure(error);
  }
  if (!stepSigner.ok) {
    return {
      success: false,
      error: stepSigner.message,
    };
  }
  const { wallet: stepWallet, signerMode } = stepSigner;

  // Get workflow ID for transaction tracking. The executor already puts
  // workflowId directly on _context for every real workflow execution, so
  // only fall back to a DB lookup when a caller supplies executionId
  // without it. The organizationId check matters separately: a direct
  // execution (app/api/execute/node/route.ts) sets both executionId and
  // organizationId but its executionId is not a workflowExecutions row, so
  // without this guard every direct execution fires a lookup that can never
  // return anything.
  let workflowId: string | undefined = _context.workflowId;
  if (!workflowId && _context.executionId && !_context.organizationId) {
    try {
      const execution = await db
        .select({ workflowId: workflowExecutions.workflowId })
        .from(workflowExecutions)
        .where(eq(workflowExecutions.id, _context.executionId))
        .then((rows) => rows[0]);
      workflowId = execution?.workflowId ?? undefined;
    } catch {
      // Non-critical - workflowId is optional for tracking
    }
  }

  const spend = await walletForSpend({
    context: _context,
    organizationId,
    chainId,
    rpcManager,
    rpcScope,
    readRpc,
    chosen: stepWallet,
    need: () =>
      Promise.resolve({
        to: tokenAddress,
        // The amount needs the token's decimals, read later; the largest one
        // estimates a few hundred gas high at most, never low.
        data: new ethers.Interface(ERC20_ABI).encodeFunctionData(
          APPROVE_FUNCTION,
          [spenderAddress, ethers.MaxUint256]
        ),
        valueWei: BigInt(0),
        token: null,
        gas: { multiplierOverride, gasLimitOverride },
        gasPaidByWallet: !shouldTrySponsorship({
          chainId,
          signerMode,
          sponsorGas,
          usePrivateMempool,
        }),
      }),
  });
  if (!spend.ok) {
    return { success: false, error: spend.message };
  }
  const signingWallet = spend.wallet;
  const walletAddress = signingWallet.address;

  // Build transaction context
  const txContext: TransactionContext = {
    organizationId,
    executionId: _context.executionId ?? `direct-${generateId()}`,
    workflowId,
    chainId,
    rpcManager,
    wallet: signingWallet,
  };

  // Try gas-sponsored execution first via Turnkey Gas Station (KEEP-464).
  // shouldTrySponsorship holds every reason the route can be declined.
  if (
    shouldTrySponsorship({
      chainId,
      signerMode,
      sponsorGas,
      usePrivateMempool,
    })
  ) {
    try {
      const [decimals, symbol] = await readRpc.executeWithFailover(
        (p) => {
          const tokenContract = new ethers.Contract(tokenAddress, ERC20_ABI, p);
          return Promise.all([
            tokenContract.decimals() as Promise<bigint>,
            tokenContract.symbol() as Promise<string>,
          ]);
        }
      );

      let amountRaw: bigint;
      let approvedAmountDisplay: string;
      if (amount.trim().toLowerCase() === "max") {
        amountRaw = ethers.MaxUint256;
        approvedAmountDisplay = "unlimited";
      } else {
        // An allowance is spent by transferFrom in raw units, so an amount the
        // user expressed in the units they were shown converts down the same
        // way a transfer does. Identity for every ordinary ERC-20. "max" never
        // reaches here: MaxUint256 is a sentinel, not a quantity.
        const multiplier = await resolveForWrite(
          (op) => readRpc.executeWithFailover(op),
          chainId,
          tokenAddress,
          rpcManager.cacheKey
        );
        if (!multiplier.ok) {
          return { success: false, error: getErrorMessage(multiplier.error) };
        }
        const converted = convertAmountForWrite(
          ethers.parseUnits(amount, Number(decimals)),
          multiplier.multiplier
        );
        if (!converted.ok) {
          return { success: false, error: converted.error };
        }
        amountRaw = converted.raw;
        approvedAmountDisplay = amount;
      }

      // Stablecoin ceiling. This step calls ERC-20 approve directly, so it
      // never passes through writeContractCore where the ceiling is applied --
      // it was the one unbounded-allowance path the cap did not cover, and the
      // cheapest complete drain a leaked key has: grant the allowance here,
      // call transferFrom off platform afterwards, where nothing checks.
      const stablecoinCap = await checkStablecoinContractCall({
        organizationId,
        chainId,
        contractAddress: tokenAddress,
        functionName: APPROVE_FUNCTION,
        inputTypes: ["address", "uint256"],
        args: [spenderAddress, amountRaw],
        context: "approve-token",
      });
      if (stablecoinCap.kind !== "allowed") {
        return {
          success: false,
          error: stablecoinCap.error,
          errorClass: ExecutionErrorType.USER,
        };
      }

      const erc20 = new ethers.Interface(ERC20_ABI);
      const refused = await refuseSponsoredSpend(
        rpcManager,
        {
          chainId,
          from: walletAddress,
          to: tokenAddress,
          data: erc20.encodeFunctionData(APPROVE_FUNCTION, [
            spenderAddress,
            amountRaw,
          ]),
          valueWei: BigInt(0),
          token: null,
        },
        {
          actionName: "approve-token",
          revertPrefix: "Token approval failed",
          contractInterface: erc20,
          token: null,
        }
      );
      if (refused) {
        return refused;
      }

      const sponsoredResult = await executeSponsoredContractTransaction({
        organizationId,
        wallet: signingWallet,
        executionId: _context.executionId ?? "direct-execution",
        chainId,
        rpc: rpcClient,
        walletAddress,
        to: tokenAddress,
        abi: ERC20_ABI,
        functionName: APPROVE_FUNCTION,
        args: [spenderAddress, amountRaw],
      });

      if (sponsoredResult !== null) {
        const explorerConfig = await db.query.explorerConfigs.findFirst({
          where: eq(explorerConfigs.chainId, chainId),
        });
        const transactionLink = explorerConfig
          ? getTransactionUrl(explorerConfig, sponsoredResult.transactionHash)
          : "";

        const executedCall = await traceExecutedCall(
          readRpc,
          sponsoredResult.transactionHash,
          { target: tokenAddress, abi: ERC20_ABI, functionName: APPROVE_FUNCTION }
        );

        return {
          success: true,
          sponsored: true,
          route: "sponsored",
          included: true,
          transactionHash: sponsoredResult.transactionHash,
          chainId,
          transactionLink,
          gasUsed: sponsoredResult.gasUsed,
          gasUsedUnits: sponsoredResult.gasUsedUnits,
          effectiveGasPrice: sponsoredResult.effectiveGasPrice,
          approvedAmount: approvedAmountDisplay,
          spender: spenderAddress,
          symbol,
          executedCall,
        };
      }

      logUserError(
        ErrorCategory.TRANSACTION,
        "[Approve Token] Sponsorship skipped (credits exhausted, chain unsupported, or client creation failed), falling back to direct signing",
        undefined,
        {
          plugin_name: "web3",
          action_name: "approve-token",
          chain_id: String(chainId),
        }
      );
    } catch (error) {
      const decision = resolveSponsoredSendError(error, {
        logPrefix: "[Approve Token]",
        actionName: "approve-token",
        chainId,
      });
      if (!decision.fallback) {
        return {
          success: false,
          error: decision.error,
          // Carried so a failOnError=false node cannot soften an unresolved
          // in-flight send into success.
          errorClass: decision.errorClass,
          sponsored: true,
          route: "sponsored",
          included: isSponsoredTxRevertError(error),
          broadcastAttempted: decision.broadcastAttempted,
          ...(decision.transactionHash
            ? { transactionHash: decision.transactionHash, chainId }
            : {}),
        };
      }
    }
  }

  // Fall back to direct signing with nonce management and RPC failover
  const adapter = getChainAdapter(chainId, rpcScope);

  // Answer gas affordability before queueing on the wallet's nonce lock. A
  // holder that cannot pay would otherwise take the lock, spend a full failover
  // round discovering that at broadcast, and stall every other execution for
  // the same wallet behind it.
  const gasCheck = await preflightGasBalance({
    rpcManager,
    chainId,
    holderAddress: resolveFundingHolder(signerMode, walletAddress),
  });
  if (!gasCheck.affordable) {
    return { success: false, error: gasCheck.message };
  }

  const sent = await withNonceSession(txContext, walletAddress, async (session): Promise<ApproveTokenResult | MinedSend<Extract<ApproveTokenResult, { success: true }>>> => {
    // Initialize wallet signer
    let signer: Awaited<ReturnType<typeof initializeWalletSigner>>;
    try {
      signer = await initializeWalletSigner(
        organizationId,
        rpcManager,
        signingWallet
      );
    } catch (error) {
      return {
        success: false,
        error: `Failed to initialize organization wallet: ${getErrorMessage(error)}`,
      };
    }

    // Keep contract instance for error formatting in catch block
    const contract = new ethers.Contract(tokenAddress, ERC20_ABI, signer);

      // Get token decimals and symbol via failover. This is a read-only
      // preflight: a decode/RPC failure here proves no broadcast was attempted.
      let decimals: bigint;
      let symbol: string;
      try {
        [decimals, symbol] = await readRpc.executeWithFailover((p) => {
          const tokenContract = new ethers.Contract(tokenAddress, ERC20_ABI, p);
          return Promise.all([
            tokenContract.decimals() as Promise<bigint>,
            tokenContract.symbol() as Promise<string>,
          ]);
        });
      } catch (error) {
        return {
          success: false,
          error: `Failed to read token metadata: ${getErrorMessage(error)}`,
          ...declaredErrorClass(error),
        };
      }

      const decimalsNum = Number(decimals);

      // Convert amount to raw units (handle "max" for unlimited approval)
      let amountRaw: bigint;
      let approvedAmountDisplay: string;
      if (amount.trim().toLowerCase() === "max") {
        amountRaw = ethers.MaxUint256;
        approvedAmountDisplay = "unlimited";
      } else {
        const multiplier = await resolveForWrite(
          (op) => readRpc.executeWithFailover(op),
          chainId,
          tokenAddress,
          rpcManager.cacheKey
        );
        if (!multiplier.ok) {
          return { success: false, error: getErrorMessage(multiplier.error) };
        }
        try {
          // Same conversion as the sponsored branch above: an allowance is
          // spent in raw units, so a UI amount converts down. Identity for
          // every ordinary ERC-20.
          const converted = convertAmountForWrite(
            ethers.parseUnits(amount, decimalsNum),
            multiplier.multiplier
          );
          if (!converted.ok) {
            return { success: false, error: converted.error };
          }
          amountRaw = converted.raw;
          approvedAmountDisplay = amount;
        } catch (error) {
          return {
            success: false,
            error: `Invalid amount format: ${getErrorMessage(error)}`,
          };
        }
      }

      // Same ceiling as the sponsored branch above. Both reach ERC-20 approve
      // directly without passing through writeContractCore, so each needs the
      // check on its own: this is the Safe/EOA path.
      const stablecoinCap = await checkStablecoinContractCall({
        organizationId,
        chainId,
        contractAddress: tokenAddress,
        functionName: APPROVE_FUNCTION,
        inputTypes: ["address", "uint256"],
        args: [spenderAddress, amountRaw],
        context: "approve-token",
      });
      if (stablecoinCap.kind !== "allowed") {
        return {
          success: false,
          error: stablecoinCap.error,
          errorClass: ExecutionErrorType.USER,
        };
      }

    let receivedTransactionHash: string | undefined;
    const sendReport: SendReport = {};
    try {
      let receipt: Awaited<ReturnType<typeof adapter.executeContractCall>>;
      if (signerMode.kind === SIGNER_MODE.SAFE_ROLE) {
        receipt = await executeContractCallAsRole(
          signer,
          {
            safeAddress: signerMode.safeAddress,
            delegateAddress: signerMode.delegateAddress,
            rolesModifierAddress: signerMode.rolesModifierAddress,
            roleKey: signerMode.roleKey,
            contractAddress: tokenAddress,
            abi: ERC20_ABI,
            functionKey: APPROVE_FUNCTION,
            args: [spenderAddress, amountRaw],
          },
          session,
          {
            chainId,
            workflowId,
            rpcManager,
            sendReport,
          }
        );
      } else if (signerMode.kind === SIGNER_MODE.SAFE) {
        receipt = await executeContractCallAsSafe(
          signer,
          {
            safeAddress: signerMode.safeAddress,
            ownerAddress: signerMode.ownerAddress,
            contractAddress: tokenAddress,
            abi: ERC20_ABI,
            functionKey: APPROVE_FUNCTION,
            args: [spenderAddress, amountRaw],
          },
          session,
          {
            chainId,
            workflowId,
            rpcManager,
            sendReport,
          }
        );
      } else {
        receipt = await adapter.executeContractCall(
          signer,
          {
            contractAddress: tokenAddress,
            abi: ERC20_ABI,
            functionKey: APPROVE_FUNCTION,
            args: [spenderAddress, amountRaw],
          },
          session,
          {
            gasOverrides: { multiplierOverride, gasLimitOverride },
            workflowId,
            rpcManager,
            sendReport,
          }
        );
      }

      receivedTransactionHash = receipt.hash;
      const gasUsedUnits = receipt.gasUsed.toString();
      const effectiveGasPrice = receipt.effectiveGasPrice.toString();
      const gasCostWei = (receipt.gasUsed * receipt.effectiveGasPrice).toString();
      const transactionLink = await adapter.getTransactionUrl(receipt.hash);

      return minedSend(receipt.hash, {
        success: true,
        transactionHash: receipt.hash,
        ...sendReportFields(sendReport),
        chainId,
        transactionLink,
        gasUsed: gasCostWei,
        gasUsedUnits,
        effectiveGasPrice,
        approvedAmount: approvedAmountDisplay,
        spender: spenderAddress,
        symbol,
      });
    } catch (error) {
      logUserError(
        ErrorCategory.TRANSACTION,
        "[Approve Token] Transaction failed",
        error,
        {
          plugin_name: "web3",
          action_name: "approve-token",
          chain_id: String(chainId),
        }
      );
      const rejection = classifyRevert(error, contract.interface);
      const broadcastHash =
        broadcastTransactionHash(error) ?? receivedTransactionHash;
      // Attributed as a system fault so the execution log records a fault
      // domain for it; a relay-determined class is more specific, so it wins.
      const errorClass =
        rpcRelayErrorClass(error) ??
        (isOnChainPendingError(error) ? ExecutionErrorType.SYSTEM : undefined);
      return {
        success: false,
        error: formatContractError(
          error,
          contract.interface,
          "Token approval failed"
        ),
        ...(errorClass ? { errorClass } : {}),
        ...(rejection.kind !== "unknown" ? { rejection } : {}),
        broadcastAttempted: broadcastAttemptedOf(error, broadcastHash, rejection),
        ...sendReportFields(sendReport),
        ...(broadcastHash ? { transactionHash: broadcastHash, chainId } : {}),
      };
    }
  });
  if (isMinedSend(sent)) {
    const executedCall = await traceExecutedCall(readRpc, sent.hash, {
      target: tokenAddress,
      abi: ERC20_ABI,
      functionName: APPROVE_FUNCTION,
    });
    return { ...sent.result, executedCall };
  }
  return sent;
}

export async function approveTokenCore(
  input: ApproveTokenCoreInput
): Promise<ApproveTokenResult> {
  const result = await approveTokenCoreImpl(input);
  if (result.success || result.broadcastAttempted !== undefined) {
    return result;
  }
  return { ...result, broadcastAttempted: false };
}
