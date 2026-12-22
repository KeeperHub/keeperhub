/**
 * Core write-contract logic shared between web3 write-contract and protocol-write steps.
 *
 * IMPORTANT: This file must NOT contain "use step" or be a step file.
 * It exists so that multiple step files can reuse write logic without
 * exporting functions from "use step" files (which breaks the workflow bundler).
 */
import "server-only";
import { broadcastAttemptedOf } from "@/lib/web3/pre-send";
import {
  type SendReport,
  type SendRoute,
  sendReportFields,
} from "@/lib/web3/submit-signed";
import type { SkippedTarget } from "@/lib/web3/bundles/plan";
import type {
  BuilderReport,
  PublicCopyReport,
} from "@/lib/web3/bundles/send-bundle";
import type { BundleSettingsInput } from "@/lib/web3/bundles/settings";
import {
  type BundleSendRoute,
  type FallbackNotSentReason,
  RUN_OUTCOME_OUTPUT,
} from "@/lib/workflow/executor/run-outcome-keys";
import {
  type BundleRoute,
  bundleOutputsOf,
  bundleSignerRefusal,
  bundleStepFor,
  prepareBundleRoute,
  sentBundleResult,
  writeAsBundle,
} from "./write-contract-bundle";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { userOrSystemErrorClass } from "@/lib/errors/classify";

import { eq } from "drizzle-orm";
import { ethers } from "ethers";
import { encodeFunctionData, type Hex } from "viem";
import {
  asRawFunctionArgs,
  coerceArgsForAbi,
  reshapeArgsForAbi,
} from "@/lib/abi/struct-args";
import { validateArgsForAbi } from "@/lib/abi/validate-args";
import { db } from "@/lib/db";
import { explorerConfigs, workflowExecutions } from "@/lib/db/schema";
import { checkStablecoinContractCall } from "@/lib/execute/stablecoin-cap";
import type { ValueLease } from "@/lib/execute/value-ledger";
import { getTransactionUrl } from "@/lib/explorer";
import {
  ErrorCategory,
  logInfo,
  logSystemWarn,
  logUserError,
} from "@/lib/logging";
import { refuseSponsoredSpend } from "@/lib/org-wallets/preflight";
import { redactAllUrls } from "@/lib/rpc/scrub-rpc-urls";
import {
  initializeWalletSigner,
} from "@/lib/web3/wallet-helpers";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import {
  builderRpcUrlsFor,
  type EvmRpcClient,
  isOrgSettingRouteError,
  rpc,
  RPC_SELECTION_CONFIG_KEY,
  RpcPurpose,
  rpcScopeFromStep,
} from "@/lib/rpc/engine";
import { type RpcProviderManager, rpcRelayErrorClass } from "@/lib/rpc/providers";
import { readRpcFor } from "@/lib/rpc/read-provider";
import { resolveWriteRpc } from "@/lib/rpc/send-provider";
import {
  describeAmbiguousKey,
  resolveAbiFunction,
} from "@/lib/abi/utils";
import { getErrorMessage, resolveFailOnError } from "@/lib/utils";
import { getAbiFunctionKey } from "@/lib/abi/function-key";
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
  noteReplayedWallet,
  stepSigningWallet,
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
import { buildErrorDecodeInterface } from "@/lib/web3/extra-error-abis";
import {
  resolveFeeOverrides,
  resolveGasLimitOverrides,
} from "@/lib/web3/gas-defaults";
import type { TriggerBlock } from "@/lib/web3/next-block-limits";
import {
  type NextBlockSimulation,
  getNextBlockSimulation,
  isNextBlockSimulationUnsupported,
  nextBlockFailure,
  readSimulationSettings,
  type SimulateAt,
  unsupportedFailure,
} from "@/lib/web3/next-block-simulation";
import { maxFeeCapFailure } from "@/lib/web3/max-fee-cap-failure";
import { resolveOrganizationContext } from "@/lib/web3/resolve-org-context";
import { sendsAsBundle } from "@/lib/web3/send-mode";
import { executeSponsoredContractTransaction } from "@/lib/web3/sponsored-transaction-manager";
import type { BroadcastInfo } from "@/lib/web3/submit-signed";
import type { ExecutedCall } from "@/lib/web3/trace-decode";
import {
  type TraceExecutedCallOptions,
  traceExecutedCall,
} from "@/lib/web3/trace-executed-call";
import {
  broadcastTransactionHash,
  isOnChainPendingError,
} from "@/lib/web3/onchain-revert";
import { resolveSponsoredSendError } from "@/lib/web3/sponsored-send-error";
import {
  feesLockedBySponsorship,
  shouldTrySponsorship,
} from "@/lib/web3/sponsorship-eligibility";
import { isSponsoredTxRevertError } from "@/lib/web3/turnkey-revert";
import {
  type TransactionContext,
  withNonceSession,
} from "@/lib/web3/transaction-manager";
import { isMinedSend, type MinedSend, minedSend } from "@/lib/web3/mined-send";

export type WriteContractCoreInput = {
  contractAddress: string;
  network: string;
  abi: string;
  abiFunction: string;
  functionArgs?: string | unknown[];
  ethValue?: string;
  gasLimitMultiplier?: string;
  // Explicit caller override for maxPriorityFeePerGas (in gwei). Bypasses the
  // chain's min/max priority-fee clamp in lib/web3/gas-strategy.ts. Use when
  // the network's mempool requires a tip above the configured floor (e.g. 0G
  // Galileo demands >= 2 gwei but the strategy floor is lower).
  priorityFeeGwei?: string;
  // Optional maxFeePerGas ceiling (in gwei). The send is refused when it is
  // below the current base fee.
  maxFeeGwei?: string;
  // Per-node "Sponsor gas" toggle. Defaults on; false skips the gas-sponsored
  // route outright so the transaction is signed and paid for by the org's own
  // wallet. Resolved through resolveSponsorGas so an unset value stays on.
  sponsorGas?: boolean;
  // "Send as" and the old flag (any stored value), read by relayUseOf in
  // getSendRpcProvider. A step that asks for the relay is never sponsored.
  sendMode?: string;
  usePrivateMempool?: unknown;
  // Send as Bundle settings, read only when sendMode is "bundle".
  bundleBlocks?: BundleSettingsInput["bundleBlocks"];
  bundleTipIncreasePercent?: BundleSettingsInput["bundleTipIncreasePercent"];
  bundleBuilders?: BundleSettingsInput["bundleBuilders"];
  notBefore?: BundleSettingsInput["notBefore"];
  sendAheadBlocks?: BundleSettingsInput["sendAheadBlocks"];
  // false: a relay failure other than a revert is retried on the public RPC, and
  // sendMode "private-relay" on a chain without a relay sends publicly.
  strict?: boolean;
  // Set only by the Write Contract step: every other caller refuses a bundle.
  allowBundle?: boolean;
  // Set only by the Write Contract step: a fee the editor locks while Sponsor
  // gas is on is ignored. API callers keep theirs and pay their own gas.
  ignoreLockedFees?: boolean;
  // Per-node Web3 Connection field. See ParsedWeb3Connection / parseWeb3Connection
  // in lib/safe/signer-resolver.ts. Missing -> "default" -> org-policy resolver.
  web3Connection?: string;
  // #2430: extra ABI documents whose error entries join the decode path, after
  // `abi`. Decoding only - `abi` still encodes the call.
  errorAbis?: string[];
  // #2470: the name of a top-level address parameter that the core sets to
  // the address paying for this call, after it resolves the signer: the Safe
  // in safe and safe-role modes, the org wallet otherwise
  // (resolveFundingHolder). The caller passes any non-empty placeholder in
  // that position. LayerZero's OFT send uses it for refundAddress, so a fee
  // refund can only go back to whoever paid it.
  payerParam?: string;
  // "next-block" runs the revert check and gas estimate as of the next block
  // (number + 1, its predicted time). Unset or "latest" = today's behaviour.
  simulateAt?: SimulateAt;
  // Block time (slot length) in seconds; unset = the chain's measured one.
  simulateTimestampOffsetSec?: string | number;
  [RPC_SELECTION_CONFIG_KEY]?: unknown;
  _context?: {
    executionId?: string;
    organizationId?: string;
    // Populated directly by the workflow executor's StepContext on every
    // real workflow execution (see executor.workflow.ts). When present,
    // skip the DB lookup below entirely; it exists only as a fallback for
    // callers that supply executionId without it.
    workflowId?: string;
    triggerBlock?: TriggerBlock;
    // The workflow node running this call; a bundle needs it.
    nodeId?: string;
    nodeName?: string;
    nodeType?: string;
    iterationIndex?: number;
    loopDepth?: number;
    // Loop-back traversals admitted in the run when the step was dispatched; unset is 0.
    loopPass?: number;
    // The step's value reservation, as a lease: a bundle records what it gives at the signing nonce.
    valueLease?: ValueLease;
  };
};

/** Where a write went: a send route, a bundle, skipped behind a bundle in flight, or waiting for Not before. */
type WriteRoute =
  | SendRoute
  | BundleSendRoute
  | typeof RUN_OUTCOME_OUTPUT.skippedInFlightRoute
  | typeof RUN_OUTCOME_OUTPUT.waitingRoute;

/** Send as Bundle outputs; see the Write Contract output fields. */
type BundleOutputs = {
  includedBlock?: number;
  targetBlocks?: number[];
  targetTipsGwei?: string[];
  notIncludedReason?: string;
  builders?: BuilderReport[];
  bundleTargetsSkipped?: SkippedTarget[];
  // Skipped in flight: the block after which the earlier bundle can no longer land.
  inFlightUntilBlock?: number;
  // Skipped behind an earlier run's public copy not mined yet: its hash.
  inFlightHash?: string;
  // With Not before set: its unix seconds, the first block that cannot precede it, the latest block read.
  notBefore?: number;
  firstAllowedBlock?: number;
  latestBlock?: number;
  sendAheadBlocks?: number;
  // A public copy (Bundle and public, or the fallback) and what became of it.
  publicCopy?: PublicCopyReport;
  fallbackSent?: boolean;
  fallbackNotSentReason?: FallbackNotSentReason;
  // A public copy is out and not mined yet: transactionHash is its hash.
  pending?: boolean;
  // On the waiting route: an operator paused bundle sends, so nothing was signed.
  paused?: boolean;
  // On the waiting route: the bundle send switch could not be read yet, so nothing was signed.
  switchUnread?: boolean;
};

export type WriteContractResult =
  | ({
      success: true;
      transactionHash?: string;
      // KEEP-966: chain the transaction was broadcast on, required for
      // independent on-chain receipt verification at execution finalize time.
      // Absent when failOnError=false (see applyFailOnError) softened an
      // execution failure into success. The failure variant below carries its
      // own transactionHash/chainId (KEEP-1084, for the direct-execution
      // finalizer to persist a receipt on a genuine, non-softened failure),
      // but applyFailOnError deliberately does not forward those fields into
      // its softened success object: the KEEP-966 reconciliation gate in
      // lib/workflow/executor/logging.ts collects every success entry with a
      // real `transactionHash` and re-verifies it against an expected
      // successful receipt, which a known revert would always fail. Carrying
      // a reverted hash here would fail the whole workflow's finalization
      // over a failure the author already chose to soften.
      chainId?: number;
      transactionLink?: string;
      gasUsed?: string;
      gasUsedUnits?: string;
      effectiveGasPrice?: string;
      result?: unknown;
      sponsored?: boolean;
      // Normalized view of the call that actually executed against the target
      // contract, recovered by tracing the transaction. For sponsored sends the
      // top-level `to` is a relayer/wrapper, so this is the only consistent way
      // to report "what ran" identically to a direct send. Omitted when the RPC
      // cannot trace the transaction.
      executedCall?: ExecutedCall;
      // Present only when failOnError=false (see applyFailOnError) softened an
      // execution failure into a success value so the workflow continues.
      // Absent on a genuine successful write; transactionHash is absent here.
      error?: string;
      rejection?: RevertKind;
      simulation?: NextBlockSimulation;
      // Where the transaction was broadcast, and whether a receipt came back.
      route?: WriteRoute;
      included?: boolean;
      // How the transaction went out; builder labels only, never URLs.
      broadcast?: BroadcastInfo;
    } & BundleOutputs)
  | ({
      success: false;
      error: string;
      rejection?: RevertKind;
      errorClass?: ExecutionErrorType;
      // The predicted block a next-block simulation ran against.
      simulation?: NextBlockSimulation;
      // Absent before broadcast. included is true for an on-chain revert.
      route?: WriteRoute;
      included?: boolean;
      // Set only when a transaction reached the chain and failed
      // there, so the finalizer can persist a receipt for the failure. Absent
      // on pre-broadcast failures, where no transaction exists.
      transactionHash?: string;
      chainId?: number;
      transactionLink?: string;
      // True when the terminal failure came from the gas-sponsored path, so
      // the finalizer can report the route accurately on a failed execution.
      sponsored?: boolean;
      broadcastAttempted?: boolean;
    } & BundleOutputs);

/**
 * Soften an execution failure into a success value when failOnError=false, so
 * the workflow continues past a revert/RPC failure instead of aborting. This is the
 * write-contract counterpart to HTTP Request's failOnError.
 *
 * Failures raised by the actual attempt to send the transaction (signer init,
 * broadcast, on-chain revert) are eligible, and so are EXTERNAL ones: a relay
 * that timed out is exactly the transient dependency failure this toggle
 * exists to skip past. Failures classified USER (bad ABI/args/address) or
 * SYSTEM (org context, wallet, RPC/Web3 Connection resolution) are
 * configuration problems that would recur on every execution, so, mirroring
 * HTTP Request's SSRF/malformed-URL carve-out, they always hard-fail
 * regardless of this flag; softening them would let a broken node config run
 * forever without the author noticing.
 *
 * Must be applied to the writeContractCore result only, AFTER
 * withStepValueCap resolves it, never inside writeContractCore: the
 * value-cap settle/release decision is keyed on the true success/failure of
 * the on-chain call. A value-cap denial (e.g. daily cap exceeded) carries no
 * `errorClass` either, but it is not a writeContractCore result and must
 * never reach this function, since a cap denial always has to hard-fail
 * regardless of the toggle.
 *
 * Every web3 URL is an RPC provider endpoint, so the error string is
 * redacted the same way withStepLogging redacts a hard failure
 * (see redactStepError in step-handler.ts). withStepLogging only redacts
 * the `success: false` branch, and this function returns `success: true`,
 * so the caller gets no redaction safety net downstream; it has to happen
 * here.
 *
 * The failure variant's transactionHash/chainId/sponsored (KEEP-1084) are
 * deliberately not carried into the softened object below. Those exist so
 * the direct-execution finalizer can persist a receipt for a genuine,
 * non-softened failure; forwarding them into a `success: true` result would
 * feed a known-reverted hash into the KEEP-966 reconciliation gate, which
 * expects every success-side transactionHash to verify as a successful
 * receipt.
 */
export function applyFailOnError(
  result: WriteContractResult,
  failOnError: unknown
): WriteContractResult {
  if (result.success || resolveFailOnError(failOnError)) {
    return result;
  }
  if (result.errorClass && result.errorClass !== ExecutionErrorType.EXTERNAL) {
    return result;
  }
  return {
    success: true,
    error: redactAllUrls(result.error),
    rejection: result.rejection,
    ...(result.simulation ? { simulation: result.simulation } : {}),
    ...sendReportFields(result),
    ...bundleOutputsOf(result),
  };
}

/**
 * Core write contract logic
 *
 * Shared between the web3 write-contract step and the future protocol-write step.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Contract interaction requires extensive validation
async function writeContractCoreImpl(
  input: WriteContractCoreInput
): Promise<WriteContractResult> {
  const {
    contractAddress,
    network,
    abi,
    abiFunction,
    functionArgs,
    ethValue,
    gasLimitMultiplier,
    priorityFeeGwei,
    maxFeeGwei,
    sponsorGas,
    web3Connection,
    errorAbis,
    payerParam,
    simulateAt,
    simulateTimestampOffsetSec,
    _context,
  } = input;
  if (!abiFunction || abiFunction.trim() === "") {
    logUserError(
      ErrorCategory.VALIDATION,
      "[Write Contract] Missing abiFunction",
      { abiFunction },
      { plugin_name: "web3", action_name: "write-contract" }
    );
    return {
      success: false,
      error: "Missing `abiFunction` in the step config",
      errorClass: ExecutionErrorType.USER,
    };
  }

  const { multiplierOverride, gasLimitOverride } =
    resolveGasLimitOverrides(gasLimitMultiplier);
  const fees = resolveFeeOverrides(priorityFeeGwei, maxFeeGwei);
  if ("error" in fees) {
    return {
      success: false,
      error: fees.error,
      errorClass: ExecutionErrorType.USER,
    };
  }
  let { priorityFeeOverride, maxFeeOverride } = fees;

  // Simulate at is hidden and ignored with Bundle: a stale stored value cannot fail the step.
  const simulationSettings =
    sendsAsBundle(input)
      ? undefined
      : readSimulationSettings(
          simulateAt,
          simulateTimestampOffsetSec,
          _context?.triggerBlock
        );
  if (simulationSettings && !simulationSettings.ok) {
    return simulationSettings.failure;
  }
  const simulation = simulationSettings?.options;

  // Validate contract address
  if (!ethers.isAddress(contractAddress)) {
    return {
      success: false,
      error: `Invalid contract address: ${contractAddress}`,
      errorClass: ExecutionErrorType.USER,
    };
  }

  // Parse ABI
  let parsedAbi: unknown;
  try {
    parsedAbi = JSON.parse(abi);
  } catch (error) {
    return {
      success: false,
      error: `Invalid ABI JSON: ${getErrorMessage(error)}`,
      errorClass: ExecutionErrorType.USER,
    };
  }

  // Validate ABI is an array
  if (!Array.isArray(parsedAbi)) {
    return {
      success: false,
      error: "ABI must be a JSON array",
      errorClass: ExecutionErrorType.USER,
    };
  }

  const resolution = resolveAbiFunction(parsedAbi, abiFunction);

  if (resolution.status === "ambiguous") {
    return {
      success: false,
      error: describeAmbiguousKey(abiFunction, resolution.candidates),
      errorClass: ExecutionErrorType.USER,
    };
  }

  if (resolution.status !== "found") {
    return {
      success: false,
      error: `Function '${abiFunction}' not found in ABI`,
      errorClass: ExecutionErrorType.USER,
    };
  }

  const functionAbi = resolution.entry;
  const abiFunctionKey = getAbiFunctionKey(parsedAbi, abiFunction, functionAbi);

  // Parse function arguments. A native array is taken as it is and a string
  // is parsed as JSON; an empty, absent or falsy value means no arguments.
  //
  // The shape test used to sit in the condition guarding this try, so an array
  // - what the executor hands over once a template inside one renders - threw
  // a TypeError from the condition itself. Nothing catches that: this function
  // is awaited inside applyWriteFailOnError, so the rejection escapes the
  // softener and failOnError: false cannot turn it into a step result. On a
  // path that broadcasts a transaction.
  let args: unknown[] = [];
  const rawArgs = asRawFunctionArgs(functionArgs);
  if (rawArgs !== undefined) {
    try {
      const parsedArgs: unknown = Array.isArray(rawArgs)
        ? rawArgs
        : JSON.parse(rawArgs);
      if (!Array.isArray(parsedArgs)) {
        return {
          success: false,
          error: "Function arguments must be a JSON array",
          errorClass: ExecutionErrorType.USER,
        };
      }
      // Filter out empty strings at the end of the array (from UI padding)
      args = parsedArgs.filter((arg, index) => {
        // Keep all non-empty values
        if (arg !== "") {
          return true;
        }
        // Keep empty strings if they're not at the end
        return parsedArgs.slice(index + 1).some((a) => a !== "");
      });
      args = reshapeArgsForAbi(args, functionAbi);
      args = coerceArgsForAbi(args, functionAbi);
      const validation = validateArgsForAbi(args, functionAbi);
      if (!validation.ok) {
        return {
          success: false,
          error: `Invalid function arguments: ${validation.error}`,
          errorClass: ExecutionErrorType.USER,
        };
      }
    } catch (error) {
      return {
        success: false,
        error: `Invalid function arguments JSON: ${getErrorMessage(error)}`,
        errorClass: ExecutionErrorType.USER,
      };
    }
  }

  // Get organizationId from _context (direct execution provides it, workflow execution derives it)
  const orgCtx = await resolveOrganizationContext(
    _context ?? {},
    "[Write Contract]",
    "write-contract"
  );
  if (!orgCtx.success) {
    return { success: false, error: orgCtx.error, errorClass: ExecutionErrorType.SYSTEM };
  }
  const { organizationId } = orgCtx;
  const rpcScope = rpcScopeFromStep(input, organizationId);

  let chainId: number;
  try {
    chainId = getChainIdFromNetwork(network);
  } catch (error) {
    logUserError(
      ErrorCategory.VALIDATION,
      "[Write Contract] Failed to resolve RPC config",
      error,
      { plugin_name: "web3", action_name: "write-contract" }
    );
    return {
      success: false,
      error: getErrorMessage(error),
      errorClass: ExecutionErrorType.SYSTEM,
    };
  }
  // A relay that never answered or a missing relay is not our platform failing.
  const resolved = await resolveWriteRpc(input, {
    chainId,
    scope: rpcScope,
    allowBundle: input.allowBundle === true,
    log: { tag: "[Write Contract]", action: "write-contract" },
    fallbackClass: ExecutionErrorType.SYSTEM,
  });
  // The trace's read RPC is resolved only after the send: a failure there skips the trace.
  const traceExecuted = async (
    hash: string,
    options: TraceExecutedCallOptions
  ): Promise<ExecutedCall | undefined> => {
    if (!resolved.ok) {
      return;
    }
    let readRpc: RpcProviderManager;
    try {
      readRpc = await readRpcFor(resolved.rpc.rpcManager, {
        chainId,
        scope: rpcScope,
      });
    } catch (error) {
      logSystemWarn(
        ErrorCategory.NETWORK_RPC,
        "[Write Contract] Read RPC unavailable after the send, trace skipped",
        error,
        { plugin_name: "web3", action_name: "write-contract", chain_id: String(chainId) }
      );
      return;
    }
    // The trace swallows its own failures.
    return await traceExecutedCall(readRpc, hash, options);
  };

  // A resumed bundle step that already sent its bundle returns it before any refusal below (RPC set-up included).
  const bundleStep =
    input.allowBundle === true && sendsAsBundle(input)
      ? bundleStepFor(input, _context)
      : undefined;
  if (bundleStep) {
    const sent = await sentBundleResult({
      route: bundleStep,
      chainId,
      organizationId,
      readWallet: async () => {
        const wallet = await stepSigningWallet(
          _context ?? {},
          organizationId,
          chainId
        );
        if (!wallet.ok) {
          throw new Error(wallet.message);
        }
        return wallet.wallet.address;
      },
      noteWallet: (address) => noteReplayedWallet(_context ?? {}, address),
      // Without an RPC the replay still returns its decided miss, or not-checked for a later check to settle.
      rpcManager: resolved.ok ? resolved.rpc.rpcManager : NO_RPC,
      traceExecuted,
      contractAddress,
      parsedAbi,
      abiFunction,
      gas: {
        multiplierOverride,
        gasLimitOverride,
        priorityFeeOverride,
        maxFeeOverride,
      },
      errorAbis,
    });
    if (sent) {
      return sent;
    }
  }
  if (!resolved.ok) {
    return { success: false, ...resolved.failure };
  }
  const {
    rpcManager,
    rpcClient,
    rpcUrl,
    relayRequested: usePrivateMempool,
  } = resolved.rpc;
  let bundleRoute: BundleRoute | undefined;
  if (resolved.rpc.bundleRequested) {
    const prepared = await prepareBundleRoute({
      organizationId,
      chainId,
      context: _context ?? {},
      config: input,
    });
    if (!prepared.ok) {
      return prepared.failure;
    }
    bundleRoute = prepared.route;
  }

  if (
    input.ignoreLockedFees &&
    (priorityFeeOverride !== undefined || maxFeeOverride !== undefined) &&
    feesLockedBySponsorship({
      chainId,
      sponsorGas,
      usePrivateMempool,
      sendsAsBundle: resolved.rpc.bundleRequested,
      simulatesNextBlock: simulation !== undefined,
      web3Connection,
    })
  ) {
    logInfo(
      "[Write Contract] Priority Fee and Max Fee ignored: Sponsor gas is on",
      { chain_id: String(chainId) }
    );
    priorityFeeOverride = undefined;
    maxFeeOverride = undefined;
  }

  // A bundle checks the cap in writeAsBundle, after its replay, in-flight and waiting checks.
  if (maxFeeOverride !== undefined && !bundleRoute) {
    const capFailure = await maxFeeCapFailure(rpcManager, maxFeeOverride);
    if (capFailure) {
      return capFailure;
    }
  }

  // Stablecoin ceiling. An ERC-20 call carries no native value, so the daily
  // value cap reserves 0 for it: a `transfer` on a USDC contract is invisible
  // to it. Checked here rather than in any one route because every write
  // entrance funnels through this core -- the contract-call API, the protocol
  // action API, check-and-execute, node execution, and the workflow steps.
  //
  // It reads `args`, which the payer overwrite below rewrites in place, so an
  // action that names a payer argument is checked after that rewrite and every
  // other one before the wallet and signer are resolved. Resolving a signer
  // can probe the chain for a roles modifier and reconcile a row, which a call
  // the ceiling will refuse should not pay for.
  const enforceStablecoinCeiling = async (): Promise<
    WriteContractResult | undefined
  > => {
    const stablecoinCap = await checkStablecoinContractCall({
      organizationId,
      chainId,
      contractAddress,
      functionName: functionAbi.name,
      inputTypes: (functionAbi.inputs ?? []).map((i) => i.type),
      args,
      context: "write-contract",
    });
    if (stablecoinCap.kind === "allowed") {
      return;
    }
    return {
      success: false,
      error: stablecoinCap.error,
      errorClass: ExecutionErrorType.USER,
    };
  };

  if (payerParam === undefined) {
    const refusal = await enforceStablecoinCeiling();
    if (refusal) {
      return refusal;
    }
  }

  // Decide whether to route this write through the org's Safe on this chain.
  // In "safe" mode msg.sender at the target contract becomes the Safe address;
  // the Turnkey EOA still signs the outer tx and pays gas.
  // The run's wallet signs, unless the step sends from a Safe (the primary's).
  let stepSigner: StepSignerResult;
  try {
    stepSigner = await resolveStepSigner({
      context: _context ?? {},
      organizationId,
      chainId,
      web3Connection,
    });
  } catch (error) {
    // A class keeps failOnError=false from softening it; USER or SYSTEM by message.
    return web3ConnectionFailure(error, userOrSystemErrorClass);
  }
  if (!stepSigner.ok) {
    return {
      success: false,
      error: stepSigner.message,
      errorClass: ExecutionErrorType.SYSTEM,
    };
  }
  const { wallet: stepWallet, signerMode } = stepSigner;
  let payerArgIndex: number | undefined;

  const signerRefusal = bundleRoute && bundleSignerRefusal(signerMode, bundleRoute.mode);
  if (signerRefusal) {
    return signerRefusal;
  }

  if (payerParam !== undefined) {
    const functionInputs = functionAbi.inputs ?? [];
    const payerIndex = functionInputs.findIndex(
      (param) => param.name === payerParam
    );
    if (
      payerIndex === -1 ||
      functionInputs[payerIndex].type !== "address" ||
      payerIndex >= args.length
    ) {
      return {
        success: false,
        error: `Cannot set the paying address: "${payerParam}" is not an address argument of ${abiFunction}`,
        errorClass: ExecutionErrorType.SYSTEM,
      };
    }
    args[payerIndex] = resolveFundingHolder(signerMode, stepWallet.address);
    payerArgIndex = payerIndex;
    const refusal = await enforceStablecoinCeiling();
    if (refusal) {
      return refusal;
    }
  }


  // Get workflow ID for transaction tracking. The executor already puts
  // workflowId directly on _context for every real workflow execution, so
  // only fall back to a DB lookup when a caller supplies executionId
  // without it. The organizationId check matters separately: a direct
  // execution (app/api/execute/node/route.ts) sets both executionId and
  // organizationId but its executionId is not a workflowExecutions row, so
  // without this guard every direct execution fires a lookup that can never
  // return anything.
  let workflowId: string | undefined = _context?.workflowId;
  if (!workflowId && _context?.executionId && !_context?.organizationId) {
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

  // Parse ethValue early so we fail fast with a friendly message.
  // Reject any non-zero value sent to a non-payable function: the UI hides
  // the field for non-payable functions, but the API and workflow layers
  // accept ethValue as an arbitrary string, so this is the authoritative
  // server-side guard against accidentally sending native tokens to a
  // function that cannot accept them (the tx would revert on-chain anyway,
  // but failing here is faster, cheaper, and produces a clearer error).
  let parsedEthValue: bigint | undefined;
  if (ethValue && ethValue.trim() !== "") {
    try {
      parsedEthValue = ethers.parseEther(ethValue);
    } catch {
      return {
        success: false,
        error: `Invalid payable value "${ethValue}" -- expected a decimal string like "0.1" or "1.5"`,
        errorClass: ExecutionErrorType.USER,
      };
    }

    if (
      parsedEthValue > BigInt(0) &&
      (functionAbi as { stateMutability?: string }).stateMutability !==
        "payable"
    ) {
      return {
        success: false,
        error: `Function '${abiFunction}' is not payable -- cannot send a non-zero value with this call`,
        errorClass: ExecutionErrorType.USER,
      };
    }
  }

  const callData = sponsoredCallData(parsedAbi, abiFunction, args);
  const spend = await walletForSpend({
    context: _context ?? {},
    organizationId,
    chainId,
    rpcManager,
    rpcScope,
    chosen: stepWallet,
    need: () =>
      Promise.resolve(
        callData === null
          ? null
          : {
              to: contractAddress,
              data: callData,
              dataFor: (holder: string) =>
                payerArgIndex === undefined
                  ? callData
                  : (sponsoredCallData(
                      parsedAbi,
                      abiFunction,
                      args.map((arg, index) =>
                        index === payerArgIndex
                          ? resolveFundingHolder(signerMode, holder)
                          : arg
                      )
                    ) ?? callData),
              valueWei: parsedEthValue ?? BigInt(0),
              token: null,
              gas: {
                multiplierOverride,
                gasLimitOverride,
                priorityFeeOverride,
                maxFeeOverride,
                bundle: bundleRoute && {
                  blocks: bundleRoute.settings.blocks,
                  tipIncreasePercent: bundleRoute.settings.tipIncreasePercent,
                  aheadBlocks: bundleRoute.settings.sendAhead?.blocks,
                },
              },
              gasPaidByWallet:
                bundleRoute !== undefined ||
                !shouldTrySponsorship({
                  chainId,
                  signerMode,
                  sponsorGas,
                  usePrivateMempool,
                  simulatesNextBlock: simulation !== undefined,
                  customFees:
                    priorityFeeOverride !== undefined ||
                    maxFeeOverride !== undefined,
                }),
            }
      ),
  });
  if (!spend.ok) {
    return {
      success: false,
      error: spend.message,
      errorClass: ExecutionErrorType.USER,
    };
  }
  const signingWallet = spend.wallet;
  // The paying address follows the wallet that signs, and is checked again.
  if (signingWallet !== stepWallet && payerArgIndex !== undefined) {
    args[payerArgIndex] = resolveFundingHolder(
      signerMode,
      signingWallet.address
    );
    const refusal = await enforceStablecoinCeiling();
    if (refusal) {
      return refusal;
    }
  }
  const walletAddress = signingWallet.address;

  // Build transaction context
  const txContext: TransactionContext = {
    organizationId,
    executionId: _context?.executionId ?? `direct-${generateId()}`,
    workflowId,
    chainId,
    rpcManager,
    wallet: signingWallet,
  };

  // A bundle never takes the sponsored route or the public mempool.
  if (bundleRoute) {
    return await writeAsBundle({
      route: bundleRoute,
      chainId,
      organizationId,
      walletAddress,
      rpcUrl,
      rpcManager,
      traceExecuted,
      triggerBlock: _context?.triggerBlock,
      txContext,
      contractAddress,
      parsedAbi,
      abiFunction,
      functionKey: abiFunctionKey,
      args,
      value: parsedEthValue,
      gas: {
        multiplierOverride,
        gasLimitOverride,
        priorityFeeOverride,
        maxFeeOverride,
      },
      errorAbis,
    });
  }

  // Try gas-sponsored execution first via Turnkey Gas Station (KEEP-464).
  // shouldTrySponsorship holds every reason the route can be declined.
  if (
    shouldTrySponsorship({
      chainId,
      signerMode,
      sponsorGas,
      usePrivateMempool,
      simulatesNextBlock: simulation !== undefined,
      customFees:
        priorityFeeOverride !== undefined || maxFeeOverride !== undefined,
    })
  ) {
    try {
      const sponsoredData = sponsoredCallData(parsedAbi, abiFunction, args);
      const declared = declaredInterface(parsedAbi);
      const refused =
        sponsoredData === null
          ? null
          : await refuseSponsoredSpend(
              rpcManager,
              {
                chainId,
                from: walletAddress,
                to: contractAddress,
                data: sponsoredData,
                valueWei: parsedEthValue ?? BigInt(0),
                token: null,
              },
              {
                actionName: "write-contract",
                revertPrefix: "Contract call failed",
                contractInterface: declared,
                wordingInterface: buildErrorDecodeInterface(declared, errorAbis),
                token: null,
              }
            );
      if (refused) {
        return refused;
      }

      const sponsoredResult = await executeSponsoredContractTransaction({
        organizationId,
        wallet: signingWallet,
        executionId: _context?.executionId ?? "direct-execution",
        chainId,
        rpc: rpcClient,
        walletAddress,
        to: contractAddress,
        // biome-ignore lint/suspicious/noExplicitAny: ABI parsed from user-provided JSON string, type is unknown[]
        abi: parsedAbi as any,
        functionName: abiFunction,
        args,
        value: parsedEthValue,
      });

      if (sponsoredResult !== null) {
        const explorerConfig = await db.query.explorerConfigs.findFirst({
          where: eq(explorerConfigs.chainId, chainId),
        });
        const transactionLink = explorerConfig
          ? getTransactionUrl(explorerConfig, sponsoredResult.transactionHash)
          : "";

        const executedCall = await traceExecuted(
          sponsoredResult.transactionHash,
          { target: contractAddress, abi: parsedAbi, functionName: abiFunction }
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
          executedCall,
        };
      }

      logUserError(
        ErrorCategory.TRANSACTION,
        "[Write Contract] Sponsorship skipped (credits exhausted, chain unsupported, or client creation failed), falling back to direct signing",
        undefined,
        {
          plugin_name: "web3",
          action_name: "write-contract",
          chain_id: String(chainId),
        }
      );
    } catch (error) {
      const decision = resolveSponsoredSendError(error, {
        logPrefix: "[Write Contract]",
        actionName: "write-contract",
        chainId,
      });
      if (!decision.fallback) {
        let sponsoredFailureLink: string | undefined;
        if (decision.transactionHash) {
          try {
            const explorerConfig = await db.query.explorerConfigs.findFirst({
              where: eq(explorerConfigs.chainId, chainId),
            });
            if (explorerConfig) {
              sponsoredFailureLink = getTransactionUrl(
                explorerConfig,
                decision.transactionHash
              );
            }
          } catch {
            // Non-critical -- the hash alone is enough to look up the tx.
          }
        }
        return {
          success: false,
          error: decision.error,
          errorClass: decision.errorClass,
          sponsored: true,
          route: "sponsored",
          included: isSponsoredTxRevertError(error),
          broadcastAttempted: decision.broadcastAttempted,
          ...(decision.transactionHash
            ? {
                transactionHash: decision.transactionHash,
                chainId,
                ...(sponsoredFailureLink
                  ? { transactionLink: sponsoredFailureLink }
                  : {}),
              }
            : {}),
        };
      }
    }
  }

  // Fall back to direct signing with nonce management and RPC failover
  const adapter = getChainAdapter(chainId, rpcScope);

  // Answer affordability before queueing on the wallet's nonce lock. A holder
  // that cannot pay would otherwise take the lock, spend a full failover round
  // discovering that at broadcast, and stall every other execution for the
  // same wallet behind it.
  const gasCheck = await preflightGasBalance({
    rpcManager,
    chainId,
    holderAddress: resolveFundingHolder(signerMode, walletAddress),
    valueWei: parsedEthValue,
  });
  if (!gasCheck.affordable) {
    return { success: false, error: gasCheck.message };
  }

  // Looked up before the wallet lock; private mempool sends stay on the relay.
  const builderRpcUrls =
    simulation !== undefined &&
    !usePrivateMempool &&
    signerMode.kind === SIGNER_MODE.EOA
      ? await builderRpcUrlsFor(rpcClient.route)
      : undefined;

  const sent = await withNonceSession(txContext, walletAddress, async (session): Promise<WriteContractResult | MinedSend<Extract<WriteContractResult, { success: true }>>> => {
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

    // Create a contract interface for error formatting on failure
    // Undefined when the ABI does not parse: errors then use generic wording.
    const contractInterface = declaredInterface(parsedAbi);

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
            contractAddress,
            abi: parsedAbi as ethers.InterfaceAbi,
            functionKey: abiFunctionKey,
            args,
            value: parsedEthValue,
          },
          session,
          {
            chainId,
            workflowId,
            rpcManager,
            simulation,
            feeOverrides: { priorityFeeOverride, maxFeeOverride },
            sendReport,
          }
        );
      } else if (signerMode.kind === SIGNER_MODE.SAFE) {
        receipt = await executeContractCallAsSafe(
          signer,
          {
            safeAddress: signerMode.safeAddress,
            ownerAddress: signerMode.ownerAddress,
            contractAddress,
            abi: parsedAbi as ethers.InterfaceAbi,
            functionKey: abiFunctionKey,
            args,
            value: parsedEthValue,
          },
          session,
          {
            chainId,
            workflowId,
            rpcManager,
            simulation,
            feeOverrides: { priorityFeeOverride, maxFeeOverride },
            sendReport,
          }
        );
      } else {
        receipt = await adapter.executeContractCall(
          signer,
          {
            contractAddress,
            abi: parsedAbi as ethers.InterfaceAbi,
            functionKey: abiFunctionKey,
            args,
            value: parsedEthValue,
          },
          session,
          {
            gasOverrides: {
              multiplierOverride,
              gasLimitOverride,
              priorityFeeOverride,
              maxFeeOverride,
            },
            workflowId,
            rpcManager,
            simulation,
            sendReport,
            builderRpcUrls,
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
        chainId,
        transactionLink,
        gasUsed: gasCostWei,
        gasUsedUnits,
        effectiveGasPrice,
        result: undefined,
        ...(receipt.simulation ? { simulation: receipt.simulation } : {}),
        ...sendReportFields(sendReport),
        ...(receipt.broadcast ? { broadcast: receipt.broadcast } : {}),
      });
    } catch (error) {
      if (isNextBlockSimulationUnsupported(error)) {
        return { ...unsupportedFailure(error, "write-contract"), broadcastAttempted: false };
      }
      logUserError(
        ErrorCategory.NETWORK_RPC,
        "[Write Contract] Function call failed",
        error,
        {
          plugin_name: "web3",
          action_name: "write-contract",
          chain_id: String(chainId),
        }
      );
      // Deliberately classify only against the contract's declared interface.
      // `errorAbis` is caller-supplied and is used only for human-readable error
      // formatting below; feeding it into classifyRevert could turn an arbitrary
      // post-broadcast error into `rejection`, stamp broadcastAttempted=false, and
      // make a live transaction look safe to retry.
      const rejection = classifyRevert(error, contractInterface);
      const broadcastHash =
        broadcastTransactionHash(error) ?? receivedTransactionHash;
      let broadcastTransactionLink: string | undefined;
      if (broadcastHash) {
        try {
          broadcastTransactionLink =
            await adapter.getTransactionUrl(broadcastHash);
        } catch {
          // Non-critical -- the hash alone is enough to look up the tx.
        }
      }
      // Set so a failOnError=false node cannot soften an unresolved in-flight
      // send into success. A relay-determined class is the more specific
      // answer, so it wins.
      const errorClass =
        rpcRelayErrorClass(error) ??
        (isOnChainPendingError(error) ? ExecutionErrorType.SYSTEM : undefined);
      return {
        success: false,
        ...nextBlockFailure(
          formatContractError(
            error,
            buildErrorDecodeInterface(contractInterface, errorAbis)
          ),
          getNextBlockSimulation(error)
        ),
        ...(errorClass ? { errorClass } : {}),
        broadcastAttempted: broadcastAttemptedOf(error, broadcastHash, rejection),
        ...(rejection.kind !== "unknown" ? { rejection } : {}),
        ...sendReportFields(sendReport),
        ...(broadcastHash
          ? {
              transactionHash: broadcastHash,
              chainId,
              ...(broadcastTransactionLink
                ? { transactionLink: broadcastTransactionLink }
                : {}),
            }
          : {}),
      };
    }
  });
  if (isMinedSend(sent)) {
    const executedCall = await traceExecuted(sent.hash, {
      target: contractAddress,
      abi: parsedAbi,
      functionName: abiFunction,
    });
    return { ...sent.result, executedCall };
  }
  return sent;
}

// A replay with no RPC for the network: every read fails, so it returns its decided miss or not-checked.
const NO_RPC = {
  executeWithFailover: (): Promise<never> =>
    Promise.reject(new Error("No RPC could be set up for this network")),
};

/** The contract's own ABI as an interface; undefined when it does not parse. */
function declaredInterface(abi: unknown): ethers.Interface | undefined {
  try {
    return new ethers.Interface(abi as ethers.InterfaceAbi);
  } catch {
    return undefined;
  }
}

/**
 * The call data the sponsored send encodes, so the pre-sign check runs what is
 * sent; null when it cannot be encoded, which the sponsored send then reports.
 */
function sponsoredCallData(
  abi: unknown,
  functionName: string,
  args: unknown[]
): Hex | null {
  try {
    // biome-ignore lint/suspicious/noExplicitAny: ABI parsed from user-provided JSON string, type is unknown[]
    return encodeFunctionData({ abi: abi as any, functionName, args });
  } catch {
    return null;
  }
}

/**
 * Explicitly marks every hashless early return as pre-broadcast evidence. This
 * intentionally overrides the disposition layer's fail-closed missing-evidence
 * default, so every future return after a send begins must set a hash or
 * broadcastAttempted itself rather than falling through this wrapper.
 */
export async function writeContractCore(
  input: WriteContractCoreInput
): Promise<WriteContractResult> {
  const result = await writeContractCoreImpl(input);
  if (result.success || result.broadcastAttempted !== undefined) {
    return result;
  }
  return { ...result, broadcastAttempted: false };
}
