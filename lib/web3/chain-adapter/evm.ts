import { ethers, isError } from "ethers";
import { markBroadcast } from "@/keeperhub-executor/lib/broadcast-marker";
import { logWarn } from "@/lib/logging";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import { getErrorMessage } from "@/lib/utils";
import { decodeRevertReason } from "@/lib/web3/decode-revert-error";
import { fixedGasLimit } from "@/lib/web3/gas-defaults";
import {
  assertGasLimitFits,
  GasLimitTooLowError,
  hasOutOfGasEvidence,
  nodeMessageOf,
} from "@/lib/web3/gas-limit-error";
import { checkGasCover } from "@/lib/web3/gas-preflight";
import {
  isOnChainPendingError,
  minedRevertError,
  OnChainPendingError,
  OnChainRevertError,
} from "@/lib/web3/onchain-revert";
import { pollReceipt, RECEIPT_WAIT_TIMEOUT_MS } from "@/lib/web3/receipt-wait";
import {
  type BroadcastInfo,
  PreBroadcastNetworkError,
  type SendReport,
  submitSignedTransactionWithFailover,
} from "@/lib/web3/submit-signed";
import type { AdaptiveGasStrategy, GasConfig } from "../gas-strategy";
import {
  type NextBlockSimulation,
  simulateSendAtNextBlock,
  tagNextBlockSimulation,
} from "../next-block-simulation";
import type { NonceManager, NonceSession } from "../nonce-manager";
import { buildChainAddressUrl, buildChainTransactionUrl } from "./explorer";
import type {
  ChainAdapter,
  ContractCallRequest,
  GasOverrides,
  ReadContractRequest,
  SendTransactionRequest,
  TransactionOptions,
  TransactionReceipt,
} from "./types";

// Tempo (4217 mainnet, 42431 Moderato testnet) settles native 0x76
// transactions whose RPC shape carries a null top level `value` and a `calls`
// array. ethers v6 `tx.wait()` arms replacement scanning that reads full
// transactions and blocks; its `formatTransactionResponse` throws BAD_DATA on
// that null `value`, so a mined Tempo tx is reported as failed. A receipt has
// no `value` or `calls` fields, so confirm by polling the receipt on Tempo.
const TEMPO_CHAIN_IDS = new Set<number>([4217, 42_431]);
const TEMPO_RECEIPT_TIMEOUT_MS = 60_000;
const TEMPO_RECEIPT_POLL_INTERVAL_MS = 1500;

type PreflightOverrides = { gasLimit?: bigint; blockTag?: number };
type LatestBlock = { number: number; gasLimit: bigint };

const MISSING_BLOCK_PATTERN =
  /header not found|unknown block|block (?:\S+ )?not found|beyond the current head/i;

type Probe = (overrides: PreflightOverrides) => Promise<unknown>;

/**
 * The Latest-mode revert check, run under a fixed Gas Limit when one is set,
 * all at one pinned block.
 * - Through a private relay, which refuses eth_call, the probe is
 *   eth_estimateGas; with no fixed limit the send's own estimate is the check.
 * - Above the network's limit (2^24 on Ethereum L1, else the block's limit): too high.
 * - A capped failure with out-of-gas evidence (revert data, or the node's
 *   out-of-gas words) is retried uncapped (a real revert throws there), then
 *   capped again: failing again means too low.
 * - Any other failure is the node's own error, thrown unchanged.
 */
async function preflightCall(
  fixed: bigint | undefined,
  probes: { relay: boolean; call: Probe; estimate: Probe },
  check: {
    chainId: number;
    latestBlock: () => Promise<LatestBlock>;
    contractInterface?: ethers.Interface;
  }
): Promise<void> {
  if (probes.relay && fixed === undefined) {
    return;
  }
  const call = probes.relay ? probes.estimate : probes.call;
  if (fixed === undefined) {
    await call({});
    return;
  }
  const block = await check.latestBlock();
  assertGasLimitFits(fixed, check.chainId, block.gasLimit);
  // A load-balanced RPC may not have the pinned block yet: try latest once.
  const pinned = (overrides: PreflightOverrides): Promise<unknown> =>
    call({ ...overrides, blockTag: block.number }).catch((error: unknown) => {
      if (!MISSING_BLOCK_PATTERN.test(nodeMessageOf(error))) {
        throw error;
      }
      return call(overrides);
    });
  const cappedRun = async (): Promise<unknown> => {
    try {
      await pinned({ gasLimit: fixed });
      return;
    } catch (error) {
      if (!(isError(error, "CALL_EXCEPTION") && hasOutOfGasEvidence(error))) {
        throw error;
      }
      return error;
    }
  };
  if ((await cappedRun()) === undefined) {
    return;
  }
  await pinned({});
  // Passing now means the first failure was a one-off node answer.
  const again = await cappedRun();
  if (again !== undefined) {
    throw new GasLimitTooLowError(
      fixed,
      { revertedWith: decodeRevertReason(again, check.contractInterface) },
      { cause: again }
    );
  }
}

/** eth_estimateGas at a pinned block; ethers' estimateGas drops the tag. */
async function estimateGasAt(
  p: ethers.Provider,
  tx: ethers.TransactionRequest,
  blockTag: number | undefined
): Promise<bigint> {
  if (blockTag === undefined || !(p instanceof ethers.JsonRpcApiProvider)) {
    return p.estimateGas(tx);
  }
  return BigInt(
    await p.send("eth_estimateGas", [
      p.getRpcTransaction(tx),
      ethers.toQuantity(blockTag),
    ])
  );
}

export class EvmChainAdapter implements ChainAdapter {
  readonly chainFamily = "evm";
  private readonly chainId: number;
  private readonly gasStrategy: AdaptiveGasStrategy;
  private readonly nonceManager: NonceManager;

  constructor(
    chainId: number,
    gasStrategy: AdaptiveGasStrategy,
    nonceManager: NonceManager
  ) {
    this.chainId = chainId;
    this.gasStrategy = gasStrategy;
    this.nonceManager = nonceManager;
  }

  async sendTransaction(
    signer: ethers.Signer,
    request: SendTransactionRequest,
    session: NonceSession,
    options: TransactionOptions
  ): Promise<TransactionReceipt> {
    const provider = signer.provider;
    if (!provider) {
      throw new Error("Signer has no provider");
    }

    const walletAddress = await signer.getAddress();
    const baseTx: ethers.TransactionRequest = {
      to: request.to,
      value: request.value,
      data: request.data,
    };

    const fixed = fixedGasLimit(options.gasOverrides.gasLimitOverride);
    const run = <T>(
      probe: (p: ethers.Provider, tx: ethers.TransactionRequest) => Promise<T>,
      overrides: PreflightOverrides
    ): Promise<T> => {
      const preflightTx = { ...baseTx, from: walletAddress, ...overrides };
      return options.rpcManager
        ? options.rpcManager.executeWithFailover(
            (rpcProvider) => probe(rpcProvider, preflightTx),
            "preflight"
          )
        : probe(provider, preflightTx);
    };
    const estimate = ({
      blockTag,
      ...rest
    }: PreflightOverrides): Promise<bigint> =>
      run((p, tx) => estimateGasAt(p, tx, blockTag), rest);
    await preflightCall(
      fixed,
      {
        relay: options.rpcManager?.hasPrivateRelayPrimary() === true,
        call: (overrides) => run((p, tx) => p.call(tx), overrides),
        estimate,
      },
      {
        chainId: this.chainId,
        latestBlock: () => this.latestBlock(provider, options),
      }
    );

    // A fixed Gas Limit is used as is, so no estimate is needed.
    let estimatedGas: bigint | undefined;
    if (fixed === undefined) {
      estimatedGas = await estimate({});
    }

    const gasConfig = await this.gasStrategy.getGasConfig(
      provider,
      estimatedGas,
      this.chainId,
      options.gasOverrides.multiplierOverride,
      options.gasOverrides.gasLimitOverride,
      options.rpcManager,
      options.gasOverrides.priorityFeeOverride,
      options.gasOverrides.maxFeeOverride
    );
    if (options.rpcManager) {
      await this.refuseUncoveredGas(
        options.rpcManager,
        walletAddress,
        gasConfig,
        request.value,
        options.gasOverrides
      );
    }
    // Taken only once the send can go, so a refusal leaves no nonce gap.
    const nonce = this.nonceManager.getNextNonce(session);

    // KEEP-565: when an rpcManager is wired, broadcast through the
    // sign-once-and-failover helper so the actual broadcast survives a
    // primary-RPC blip between resolveActiveRpcUrl() and send. Signing
    // happens exactly once; helper reconciles on broadcast error
    // (already-known / nonce-too-low) by checking chain state before
    // re-throwing. Falls back to direct signer.sendTransaction when no
    // manager is provided (legacy callers; tracked by KEEP-548 for full
    // adoption).
    const txRequest = {
      ...baseTx,
      from: walletAddress,
      nonce,
      gasLimit: gasConfig.gasLimit,
      maxFeePerGas: gasConfig.maxFeePerGas,
      maxPriorityFeePerGas: gasConfig.maxPriorityFeePerGas,
      chainId: this.chainId,
    };
    let tx: ethers.TransactionResponse;
    if (options.rpcManager) {
      tx = (
        await submitSignedTransactionWithFailover(
          signer,
          txRequest,
          options.rpcManager,
          options.sendReport
        )
      ).response;
    } else {
      tx = await signer.sendTransaction(txRequest);
    }
    // Issue #2289: the transaction is on the wire - record the broadcast
    // stage (sidecar marker + process-local counter, best-effort).
    markBroadcast();

    return this.confirmTransaction(tx, session, nonce, gasConfig, options);
  }

  async executeContractCall(
    signer: ethers.Signer,
    request: ContractCallRequest,
    session: NonceSession,
    options: TransactionOptions
  ): Promise<TransactionReceipt> {
    const provider = signer.provider;
    if (!provider) {
      throw new Error("Signer has no provider");
    }

    let contract: ethers.Contract;
    try {
      contract = new ethers.Contract(
        request.contractAddress,
        request.abi,
        signer
      );
    } catch (error) {
      throw new Error(
        `Failed to create contract instance: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // Use getFunction() so ABI names that collide with BaseContract built-ins
    // (e.g. getAddress, attach, connect, queryFilter) resolve to the ABI fragment
    // instead of the inherited method.
    const fn = contract.getFunction(request.functionKey);

    const signerAddress = await signer.getAddress();

    const fixed = fixedGasLimit(options.gasOverrides.gasLimitOverride);
    let estimatedGas: bigint | undefined;
    let simulation: NextBlockSimulation | undefined;
    if (options.simulation) {
      if (!options.rpcManager) {
        throw new Error("Next-block simulation requires an RPC manager");
      }
      // The estimate with block overrides is the revert check here, so it runs
      // even with a fixed Gas Limit, and fails when the limit is below it.
      const simulated = await simulateSendAtNextBlock(options.rpcManager, {
        chainId: this.chainId,
        gasLimit: fixed,
        contractInterface: contract.interface,
        tx: {
          from: signerAddress,
          to: request.contractAddress,
          data: contract.interface.encodeFunctionData(
            request.functionKey,
            request.args
          ),
          value: request.value,
        },
        options: options.simulation,
      });
      estimatedGas = simulated.gasEstimate;
      simulation = simulated.simulation;
    } else {
      const callOverrides = {
        ...(request.value ? { value: request.value } : {}),
        from: signerAddress,
      };
      const run = <T>(
        probe: (
          method: ethers.BaseContractMethod,
          p: ethers.Provider
        ) => Promise<T>
      ): Promise<T> =>
        options.rpcManager
          ? options.rpcManager.executeWithFailover(
              (rpcProvider) =>
                probe(
                  new ethers.Contract(
                    request.contractAddress,
                    request.abi,
                    rpcProvider
                  ).getFunction(request.functionKey),
                  rpcProvider
                ),
              "preflight"
            )
          : probe(fn, provider);
      const estimate = ({
        blockTag,
        ...rest
      }: PreflightOverrides): Promise<bigint> =>
        run(async (method, p) => {
          const overrides = { ...callOverrides, ...rest };
          if (blockTag === undefined) {
            return method.estimateGas(...request.args, overrides);
          }
          const tx = await method.populateTransaction(
            ...request.args,
            overrides
          );
          return estimateGasAt(p, tx, blockTag);
        });
      await preflightCall(
        fixed,
        {
          relay: options.rpcManager?.hasPrivateRelayPrimary() === true,
          call: (overrides) =>
            run((method) =>
              method.staticCall(...request.args, {
                ...callOverrides,
                ...overrides,
              })
            ),
          estimate,
        },
        {
          chainId: this.chainId,
          latestBlock: () => this.latestBlock(provider, options),
          contractInterface: contract.interface,
        }
      );

      // A fixed Gas Limit is used as is, so no estimate is needed.
      if (fixed === undefined) {
        estimatedGas = await estimate({});
      }
    }

    // A failure after a passed next-block check (broadcast, confirm, on-chain
    // revert) still reports the block it was predicted for.
    try {
      const gasConfig = await this.gasStrategy.getGasConfig(
        provider,
        estimatedGas,
        this.chainId,
        options.gasOverrides.multiplierOverride,
        options.gasOverrides.gasLimitOverride,
        options.rpcManager,
        options.gasOverrides.priorityFeeOverride,
        options.gasOverrides.maxFeeOverride
      );
      // A next-block send cannot wait to confirm a shortfall: the chain decides.
      if (options.rpcManager && !simulation) {
        await this.refuseUncoveredGas(
          options.rpcManager,
          signerAddress,
          gasConfig,
          request.value,
          options.gasOverrides
        );
      }
      // Taken only once the send can go, so a refusal leaves no nonce gap.
      const nonce = this.nonceManager.getNextNonce(session);

      // KEEP-565: route the broadcast through submitSignedTransactionWithFailover
      // when a manager is available. We encode the calldata via the contract's
      // own Interface and pass an explicit TransactionRequest -- the helper
      // populates / signs / broadcasts with failover and reconciles on error.
      // Direct `fn(...)` call kept as fallback for callers without an
      // rpcManager (legacy code paths; tracked by KEEP-548).
      let tx: ethers.TransactionResponse;
      let broadcastInfo: BroadcastInfo | undefined;
      if (options.rpcManager) {
        const calldata = contract.interface.encodeFunctionData(
          request.functionKey,
          request.args
        );
        const txRequest = {
          to: request.contractAddress,
          data: calldata,
          from: signerAddress,
          nonce,
          gasLimit: gasConfig.gasLimit,
          maxFeePerGas: gasConfig.maxFeePerGas,
          maxPriorityFeePerGas: gasConfig.maxPriorityFeePerGas,
          chainId: this.chainId,
          ...(request.value ? { value: request.value } : {}),
        };
        const broadcast = await submitSignedTransactionWithFailover(
          signer,
          txRequest,
          options.rpcManager,
          options.sendReport,
          // Builders only for next-block sends, where the block matters.
          simulation ? { builderRpcUrls: options.builderRpcUrls } : {}
        );
        tx = broadcast.response;
        broadcastInfo = broadcast.broadcast;
      } else {
        tx = await fn(...request.args, {
          nonce,
          gasLimit: gasConfig.gasLimit,
          maxFeePerGas: gasConfig.maxFeePerGas,
          maxPriorityFeePerGas: gasConfig.maxPriorityFeePerGas,
          ...(request.value ? { value: request.value } : {}),
        });
      }
      // Issue #2289: the transaction is on the wire - record the broadcast
      // stage (sidecar marker + process-local counter, best-effort).
      markBroadcast();

      const receipt = await this.confirmTransaction(
        tx,
        session,
        nonce,
        gasConfig,
        options
      );
      return {
        ...receipt,
        ...(simulation ? { simulation } : {}),
        ...(broadcastInfo ? { broadcast: broadcastInfo } : {}),
      };
    } catch (error) {
      throw simulation ? tagNextBlockSimulation(error, simulation) : error;
    }
  }

  /** Refuses, unsigned, a send the chain would refuse for its gas cost. */
  private async refuseUncoveredGas(
    rpcManager: RpcProviderManager,
    holder: string,
    gasConfig: GasConfig,
    valueWei: bigint | undefined,
    overrides: GasOverrides
  ): Promise<void> {
    // Tempo pays fees in a token, not the native balance.
    if (TEMPO_CHAIN_IDS.has(this.chainId)) {
      return;
    }
    // Only a cap that set the fee is worth lowering; else the tip may be.
    const capSetFee =
      overrides.maxFeeOverride !== undefined &&
      gasConfig.maxFeePerGas === overrides.maxFeeOverride;
    const check = await checkGasCover(rpcManager, {
      chainId: this.chainId,
      holder,
      gasLimit: gasConfig.gasLimit,
      maxFeePerGas: gasConfig.maxFeePerGas,
      valueWei: valueWei ?? BigInt(0),
      authorSet: {
        gasLimit:
          fixedGasLimit(overrides.gasLimitOverride) !== undefined ||
          (overrides.multiplierOverride ?? 1) > 1,
        maxFee: capSetFee,
        priorityFee:
          !capSetFee &&
          (overrides.priorityFeeOverride ?? BigInt(0)) > BigInt(0),
      },
    });
    if (!check.ok) {
      // Read as "not sent" only; nothing retries on it.
      throw new PreBroadcastNetworkError(check.message, undefined);
    }
  }

  private async latestBlock(
    provider: ethers.Provider,
    options: TransactionOptions
  ): Promise<LatestBlock> {
    const block = options.rpcManager
      ? await options.rpcManager.executeWithFailover(
          (rpcProvider) => rpcProvider.getBlock("latest"),
          "read"
        )
      : await provider.getBlock("latest");
    if (!block) {
      throw new Error("The RPC returned no latest block");
    }
    return { number: block.number, gasLimit: block.gasLimit };
  }

  async readContract(
    rpcManager: RpcProviderManager,
    request: ReadContractRequest
  ): Promise<unknown> {
    return await rpcManager.executeWithFailover(async (provider) => {
      const contract = new ethers.Contract(
        request.contractAddress,
        request.abi,
        provider
      );

      // Use getFunction() so ABI names that collide with BaseContract built-ins
      // (e.g. getAddress, attach, connect, queryFilter) resolve to the ABI
      // fragment instead of the inherited method.
      const fn = contract.getFunction(request.functionKey);

      // ethers reads a trailing object as call overrides, which is how the
      // write path passes its own `from` above. Build it only when a caller
      // was given: with the field unset nothing is appended and the call is
      // identical to the one made before this field existed.
      const overrides = request.callerAddress
        ? [{ from: request.callerAddress }]
        : [];

      return request.isView
        ? await fn(...request.args, ...overrides)
        : await fn.staticCall(...request.args, ...overrides);
    });
  }

  async getBalance(
    rpcManager: RpcProviderManager | undefined,
    address: string
  ): Promise<bigint> {
    if (!rpcManager) {
      throw new Error("[EvmChainAdapter] getBalance requires an rpcManager");
    }
    return await rpcManager.executeWithFailover(async (provider) =>
      provider.getBalance(address)
    );
  }

  async executeWithFailover<T>(
    rpcManager: RpcProviderManager,
    operation: (provider: ethers.JsonRpcProvider) => Promise<T>,
    operationType?: "read" | "write"
  ): Promise<T> {
    return await rpcManager.executeWithFailover(operation, operationType);
  }

  // The explorer URL is cosmetic. A failure building it (e.g. the explorer-config
  // lookup throwing) must never propagate: transfer steps call this after the
  // transaction is already mined, inside the try/catch that maps a throw to a
  // failed result, so a throw here would report a completed transfer as failed.
  async getTransactionUrl(txHash: string): Promise<string> {
    try {
      return await buildChainTransactionUrl(this.chainId, txHash);
    } catch (error) {
      logWarn(
        `[EvmChainAdapter] Failed to build transaction explorer URL: ${getErrorMessage(error)}`,
        { chain_id: String(this.chainId) }
      );
      return "";
    }
  }

  async getAddressUrl(address: string): Promise<string> {
    try {
      return await buildChainAddressUrl(this.chainId, address);
    } catch (error) {
      logWarn(
        `[EvmChainAdapter] Failed to build address explorer URL: ${getErrorMessage(error)}`,
        { chain_id: String(this.chainId) }
      );
      return "";
    }
  }

  // Confirm by polling the receipt directly by hash instead of ethers
  // `tx.wait()`. Used on Tempo, where wait()'s replacement scan parses full
  // 0x76 transactions and throws BAD_DATA on their null `value`, failing an
  // already mined tx. Prefers the rpcManager (failover) and falls back to the
  // response's own provider for legacy callers.
  private async waitForReceiptByHash(
    tx: ethers.TransactionResponse,
    options: TransactionOptions
  ): Promise<ethers.TransactionReceipt> {
    const { rpcManager } = options;
    const provider = tx.provider;
    const fetchReceipt = (): Promise<ethers.TransactionReceipt | null> => {
      if (rpcManager) {
        return rpcManager.executeWithFailover(
          (p) => p.getTransactionReceipt(tx.hash),
          "read"
        );
      }
      if (!provider) {
        throw new Error("Transaction has no provider to poll for a receipt");
      }
      return provider.getTransactionReceipt(tx.hash);
    };

    // A failed read is post-broadcast: it keeps polling until the deadline.
    const outcome = await pollReceipt(fetchReceipt, {
      timeoutMs: TEMPO_RECEIPT_TIMEOUT_MS,
      intervalMs: TEMPO_RECEIPT_POLL_INTERVAL_MS,
    });
    if (outcome.receipt) {
      return outcome.receipt;
    }
    const { lastReadError } = outcome;
    // The poll ran out of time, but the transaction is on the network: the
    // same unknown-not-failed case as an empty receipt in confirmTransaction
    // below. The hash rides on the error rather than living only in the
    // message text, so the finalizer can settle the row as `unconfirmed` and
    // hand it to the reconciler.
    throw new OnChainPendingError({
      message: lastReadError
        ? `Timed out waiting for Tempo transaction receipt (${tx.hash}); last read failed: ${getErrorMessage(lastReadError)}`
        : `Timed out waiting for Tempo transaction receipt (${tx.hash})`,
      transactionHash: tx.hash,
    });
  }

  // Confirm through ethers `tx.wait()`, converting its post-broadcast throws
  // into the carriers the finalizer understands (#2177).
  //
  // `tx.wait()` with no argument runs at confirms = 1, and at that setting
  // ethers never resolves null: it returns a receipt, keeps waiting, or throws.
  // So the genuine "broadcast, outcome unreadable" cases on this path arrive as
  // throws, and an unclassified throw loses the hash: the row is stamped
  // terminally failed with a null transaction_hash, outside the reconciler
  // scan. That is #2020, on the path that carries most traffic.
  private async waitForReceiptViaEthers(
    tx: ethers.TransactionResponse
  ): Promise<ethers.TransactionReceipt> {
    try {
      // Bounded (see RECEIPT_WAIT_TIMEOUT_MS): ethers rejects with code
      // TIMEOUT once the deadline passes, which the unknown-code default at
      // the end of the catch below turns into an OnChainPendingError carrying
      // the hash. That is the correct reading -- the deadline tells us we
      // stopped looking, never that the transaction failed -- so the row
      // settles `unconfirmed` and the reconciler keeps watching, instead of
      // the step hanging until the reaper takes it and loses the hash.
      const receipt = await tx.wait(1, RECEIPT_WAIT_TIMEOUT_MS);
      if (receipt) {
        return receipt;
      }
      // Unreachable against real ethers at confirms = 1; kept because the
      // declared type allows null and an explicit wait(0) caller could reach it.
      throw new OnChainPendingError({
        message: "Transaction sent but receipt not available",
        transactionHash: tx.hash,
      });
    } catch (error) {
      // The module's own duck-typed guard, not `instanceof`: onchain-revert is
      // `server-only` and can be instantiated in more than one module registry,
      // where the classes are distinct and `instanceof` silently misses.
      if (isOnChainPendingError(error)) {
        throw error;
      }
      const code = (error as { code?: string } | null)?.code;

      // A detected revert is a SETTLED failure, not an unknown one, so it goes
      // to the revert path: the row is closed rather than left to reconcile.
      if (code === "CALL_EXCEPTION") {
        const reverted = (error as { receipt?: ethers.TransactionReceipt })
          .receipt;
        // The mined receipt goes back so the caller's status check settles it.
        if (reverted) {
          return reverted;
        }
        throw new OnChainRevertError({
          message: `Transaction ${tx.hash} reverted on-chain (${getErrorMessage(error)})`,
          transactionHash: tx.hash,
        });
      }

      if (code === "TRANSACTION_REPLACED") {
        const replaced = error as {
          cancelled?: boolean;
          reason?: string;
          receipt?: ethers.TransactionReceipt;
        };
        // `cancelled` is mechanical in ethers (provider.ts): it is true for
        // reason "replaced" or "cancelled", false for "repriced".
        //
        // repriced: same work, same nonce, higher fee. The replacement receipt
        // IS our result, so fall through to the normal status checks instead of
        // failing. The hash worth recording is the replacement one — the
        // original hash will never confirm, and a row carrying it could never
        // be resolved by any scan.
        if (replaced.cancelled === false && replaced.receipt) {
          return replaced.receipt;
        }
        // replaced / cancelled: our transaction was not executed and never will
        // be, because the nonce is spent by something else. That is conclusive,
        // not unknown. Routing it to pending would create a row the reconciler
        // can never close — #2020 entered from the other end.
        //
        // The hash on the error stays OURS. The replacement is a transaction
        // we did not send and it usually succeeded, so recording its hash
        // would let the finalizer re-verify a stranger's receipt: `verified:
        // true` off the status alone, and the reconciler settles this
        // execution `completed`.
        // The replacement hash belongs in the message, where it still tells
        // whoever reads the row which transaction took the nonce, and `reason`
        // stays there too because "cancelled" and "replaced" mean different
        // things to that reader.
        //
        // Only an explicit `cancelled` is conclusive. An absent one is a shape
        // we do not recognise, and unknown shapes take the pending default
        // below for the same reason unknown codes do.
        if (typeof replaced.cancelled === "boolean") {
          const landed = replaced.receipt?.hash ?? tx.hash;
          throw new OnChainRevertError({
            message: `Transaction ${tx.hash} was ${replaced.reason ?? "replaced"} by ${landed}; its effects cannot be assured`,
            transactionHash: tx.hash,
            blockNumber: replaced.receipt?.blockNumber,
          });
        }
      }

      // Everything else — provider, network, TIMEOUT, BAD_DATA out of the
      // receipt read or the block listener — is genuinely unknown.
      //
      // Unknown CODES default here too, deliberately: if a future ethers
      // version adds a code we do not classify, treating it as terminal
      // re-creates #2020 for that code, while treating it as pending costs
      // only a row the reconciler resolves. Cheap in one direction, expensive
      // in the other.
      throw new OnChainPendingError({
        message: `Transaction sent but receipt could not be read (${getErrorMessage(error)})`,
        transactionHash: tx.hash,
      });
    }
  }

  private async confirmTransaction(
    tx: ethers.TransactionResponse,
    session: NonceSession,
    nonce: number,
    gasConfig: GasConfig,
    options: TransactionOptions
  ): Promise<TransactionReceipt> {
    const report: SendReport = options.sendReport ?? {};
    await this.nonceManager.recordTransaction(
      session,
      nonce,
      tx.hash,
      options.workflowId,
      gasConfig.maxFeePerGas.toString()
    );

    const receipt = TEMPO_CHAIN_IDS.has(this.chainId)
      ? await this.waitForReceiptByHash(tx, options)
      : await this.waitForReceiptViaEthers(tx);
    if (!receipt) {
      // The transaction is on the network -- the nonce manager was handed its
      // hash a few lines above -- we simply could not read its outcome. That is
      // unknown, not failed, so the hash rides on the error: the finalizer
      // re-verifies it, settles the row as `unconfirmed`, and the reconciler
      // keeps watching until the chain answers. Throwing a bare Error here
      // dropped the hash and stamped a terminal failure for a transaction that
      // existed on-chain and nowhere in our data.
      throw new OnChainPendingError({
        message: "Transaction sent but receipt not available",
        transactionHash: tx.hash,
      });
    }
    report.included = true;
    // ethers v6 wait() throws CALL_EXCEPTION on reverts it can detect, but
    // that detection is provider-dependent; a tx that passed the staticCall
    // preflight and reverted only at inclusion time can still resolve here.
    // status 0 is authoritative: never report a reverted tx as confirmed.
    if (receipt.status === 0) {
      throw minedRevertError(
        receipt,
        gasConfig.gasLimit,
        fixedGasLimit(options.gasOverrides.gasLimitOverride) !== undefined
      );
    }

    await this.nonceManager.confirmTransaction(tx.hash);

    return {
      hash: receipt.hash,
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.gasPrice,
      blockNumber: receipt.blockNumber,
    };
  }
}
