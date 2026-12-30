/**
 * KEEP-966: independent, synchronous on-chain verification of claimed
 * transaction hashes.
 *
 * This is the one place that re-checks a write's outcome against the chain
 * itself rather than trusting whatever `success` boolean the write path
 * self-reported. It is called from the two execution finalize chokepoints
 * (direct-execute's completeExecution, workflow's logWorkflowCompleteDb /
 * selfHealWorkflowAfterLateStepCommit) so that "completed" can only be
 * written once every claimed hash has independently verified.
 *
 * Deliberately fail-closed: any hash that can't be positively confirmed
 * within the bounded retry budget below (RPC timeout, receipt not yet
 * visible) resolves to `verified: false`, never `verified: true`.
 */
import "server-only";
import type { Connection, SignatureStatus } from "@solana/web3.js";
import { ethers } from "ethers";
import {
  orgRpcSource,
  RpcRouteError,
  type RpcScope,
  RpcScopeKind,
  RpcSelectionMode,
  rpc,
} from "@/lib/rpc/engine";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import type { SolanaProviderManager } from "@/lib/rpc/providers/solana";
import { isSolanaChain } from "@/lib/rpc/solana-chains";
import { sleep } from "@/lib/sleep";

export type ReceiptStatus =
  | "success"
  | "reverted"
  | "not_found"
  | "timeout"
  | "safe_inner_failure";

export type ReceiptVerificationResult = {
  hash: string;
  chainId: number;
  verified: boolean;
  status: ReceiptStatus;
  blockNumber?: number;
  gasUsed?: string;
  verifiedAt: string;
};

// Statuses where the chain gave an answer. The rest mean we could not read the
// receipt, which is not the same as the transaction having failed, and callers
// must be able to tell those apart before they settle anything as failed.
const CONCLUSIVE_STATUSES: ReadonlySet<ReceiptStatus> = new Set([
  "success",
  "reverted",
  "safe_inner_failure",
]);

export function isConclusiveReceiptStatus(status: ReceiptStatus): boolean {
  return CONCLUSIVE_STATUSES.has(status);
}

/**
 * True when at least one hash could not be read at all, so the batch's outcome
 * is unknown rather than failed.
 */
export function hasUnreadableReceipt(
  results: readonly { verified: boolean; status: ReceiptStatus }[]
): boolean {
  return results.some(
    (result) => !(result.verified || isConclusiveReceiptStatus(result.status))
  );
}

// The write path has already broadcast and waited for this receipt once before
// returning, so this is a fast independent re-fetch, not a fresh confirmation
// wait. Retries here only apply to attempts that throw: a null answer counts as
// a successful call, so they buy resilience against transport failures rather
// than against a lagging node.
const VERIFY_MAX_RETRIES = 5;
const VERIFY_TIMEOUT_MS = 8000;
const VERIFY_CONCURRENCY_LIMIT = 20;

// A single miss is not evidence of absence. RPC hosts sit behind load
// balancers, so the node that answers this read can be a block or two behind
// the one the write path used. A receipt has been observed being found and then
// reported missing 8ms later on the same chain, so re-ask before concluding it
// is not there.
//
// This bounds how many rounds start, not elapsed time: the deadline is only
// checked between rounds, so one already in flight runs to completion. Rounds
// against a responsive endpoint cost milliseconds, but a round whose endpoints
// time out instead of answering can overrun the budget by
// VERIFY_MAX_RETRIES x VERIFY_TIMEOUT_MS plus the provider manager's own
// exponential backoff between attempts (1s, 2s, 4s, 5s, i.e. 12s at five
// retries), per provider, primary then fallback. At the constants above that
// is about 104s of wall clock, not the 12s this budget names, and the
// finalize gate it sits behind is a synchronous HTTP path. That case only
// arises for a transaction no endpoint can see, which the unconfirmed state
// and the reconciler then own.
const LOOKUP_BUDGET_MS = 12_000;
const LOOKUP_RETRY_DELAY_MS = 1500;

// Gnosis Safe's execTransaction always emits exactly one of these -- never
// neither. A receipt with status 1 (outer tx succeeded) can still carry
// ExecutionFailure when the wrapped inner call reverted; Safe swallows that
// as an event rather than reverting the whole transaction, so plain
// receipt.status checks miss it entirely.
//
// Reachability, verified on Sepolia against a real owner-signed Safe: this
// branch cannot fire for transactions KeeperHub itself builds.
// buildExecTransactionCalldata in lib/safe/allowance-module.ts passes
// safeTxGas=0, baseGas=0, gasPrice=0, and Safe's
// `require(success || safeTxGas != 0 || gasPrice != 0)` therefore reverts the
// whole outer transaction on inner failure -- receipt status 0, no logs,
// caught by the plain status check above. With safeTxGas non-zero the same
// call yields status 1 plus ExecutionFailure, which is what this decodes.
//
// It is kept because the cost is one topic comparison and the failure mode it
// covers is silent: any future path that submits a Safe transaction it did not
// construct (executing a queued transaction created in the Safe UI, say, where
// safeTxGas is set by the proposer) reaches it immediately. Do not delete this
// on the grounds that nothing currently triggers it -- delete it only if Safe
// support itself is removed.
const SAFE_EXECUTION_EVENTS_ABI = [
  "event ExecutionSuccess(bytes32 txHash, uint256 payment)",
  "event ExecutionFailure(bytes32 txHash, uint256 payment)",
] as const;
const safeEventsInterface = new ethers.Interface(SAFE_EXECUTION_EVENTS_ABI);
// Non-null: the ABI fragment above is a fixed, valid literal, so this always resolves.
const SAFE_EXECUTION_FAILURE_TOPIC =
  safeEventsInterface.getEvent("ExecutionFailure")?.topicHash;

function hasSafeExecutionFailureLog(
  receipt: ethers.TransactionReceipt
): boolean {
  return receipt.logs.some(
    (log) => log.topics[0] === SAFE_EXECUTION_FAILURE_TOPIC
  );
}

const VERIFY_REQUEST = {
  tuning: { maxRetries: VERIFY_MAX_RETRIES, timeoutMs: VERIFY_TIMEOUT_MS },
  // Reading a receipt is not what the step used to send it.
  unattributed: true,
} as const;

/**
 * The scope's own route first, then each enabled config the organization
 * holds on the chain. A receipt is public, so any endpoint the organization
 * trusts can read it, even when the step that sent it pinned a config the
 * scope here does not name.
 */
async function verificationScopes(
  scope: RpcScope,
  chainId: number
): Promise<RpcScope[]> {
  if (scope.kind !== RpcScopeKind.ORG) {
    return [scope];
  }
  const { configs } = await orgRpcSource.load(scope.organizationId, chainId);
  const pinned =
    scope.selection.mode === RpcSelectionMode.CONFIG
      ? scope.selection.configId
      : null;
  const others = configs
    .filter((config) => config.enabled && config.id !== pinned)
    .map(
      (config): RpcScope => ({
        ...scope,
        selection: { mode: RpcSelectionMode.CONFIG, configId: config.id },
      })
    );
  return [scope, ...others];
}

/**
 * A manager with the verification budget above on the first scope that can
 * route the chain. A chain none can route (unknown chain, not covered under
 * own RPC only) yields null, which reads as unreadable rather than failed.
 */
async function firstRoutableManager<TManager>(
  scope: RpcScope,
  chainId: number,
  open: (candidate: RpcScope) => Promise<{ manager: TManager }>
): Promise<TManager | null> {
  for (const candidate of await verificationScopes(scope, chainId)) {
    try {
      return (await open(candidate)).manager;
    } catch (error) {
      if (!(error instanceof RpcRouteError)) {
        throw error;
      }
    }
  }
  return null;
}

function buildVerificationManager(
  scope: RpcScope,
  chainId: number
): Promise<RpcProviderManager | null> {
  return firstRoutableManager(scope, chainId, (candidate) =>
    rpc.evm(candidate, chainId, VERIFY_REQUEST)
  );
}

function buildSolanaVerificationManager(
  scope: RpcScope,
  chainId: number
): Promise<SolanaProviderManager | null> {
  return firstRoutableManager(scope, chainId, (candidate) =>
    rpc.solana(candidate, chainId, VERIFY_REQUEST)
  );
}

type ReceiptLookup = {
  receipt: ethers.TransactionReceipt | null;
  /** True when at least one read errored rather than answering "no receipt". */
  errored: boolean;
};

/** Shrinkable in tests so the retry budget does not add wall-clock time. */
export type ReceiptLookupOptions = {
  budgetMs?: number;
  retryDelayMs?: number;
};

/**
 * Ask every available endpoint for the receipt, repeatedly, until one answers
 * or the budget runs out.
 *
 * `getTransactionReceipt` resolves to null for an unknown hash rather than
 * throwing, so `executeWithFailover` treats a miss as a successful call and
 * never moves to the fallback endpoint. That makes the fallback unreachable
 * for exactly the case it exists to cover, so a null answer is followed by an
 * explicit read against the fallback provider.
 */
async function lookupReceipt(
  hash: string,
  manager: RpcProviderManager,
  options: ReceiptLookupOptions = {}
): Promise<ReceiptLookup> {
  const budgetMs = options.budgetMs ?? LOOKUP_BUDGET_MS;
  const retryDelayMs = options.retryDelayMs ?? LOOKUP_RETRY_DELAY_MS;
  const deadline = Date.now() + budgetMs;
  let errored = false;
  let firstRound = true;

  while (firstRound || Date.now() < deadline) {
    if (!firstRound) {
      await sleep(retryDelayMs);
    }
    firstRound = false;

    try {
      const receipt = await manager.executeWithFailover(
        (provider) => provider.getTransactionReceipt(hash),
        "read"
      );
      if (receipt) {
        return { receipt, errored: false };
      }
    } catch {
      errored = true;
    }

    const fallback = manager.getFallbackProvider();
    if (fallback) {
      try {
        const receipt = await fallback.getTransactionReceipt(hash);
        if (receipt) {
          return { receipt, errored: false };
        }
      } catch {
        errored = true;
      }
    }
  }

  return { receipt: null, errored };
}

async function verifySingleReceipt(
  hash: string,
  chainId: number,
  manager: RpcProviderManager,
  options: ReceiptLookupOptions = {}
): Promise<ReceiptVerificationResult> {
  const verifiedAt = new Date().toISOString();

  const { receipt, errored } = await lookupReceipt(hash, manager, options);

  if (!receipt) {
    return {
      hash,
      chainId,
      verified: false,
      // "Every endpoint errored" and "every endpoint answered, none had it"
      // are different operational problems, so keep them distinguishable.
      status: errored ? "timeout" : "not_found",
      verifiedAt,
    };
  }

  const blockNumber = receipt.blockNumber;
  const gasUsed = receipt.gasUsed.toString();

  if (receipt.status === 0) {
    return {
      hash,
      chainId,
      verified: false,
      status: "reverted",
      blockNumber,
      gasUsed,
      verifiedAt,
    };
  }

  if (hasSafeExecutionFailureLog(receipt)) {
    return {
      hash,
      chainId,
      verified: false,
      status: "safe_inner_failure",
      blockNumber,
      gasUsed,
      verifiedAt,
    };
  }

  return {
    hash,
    chainId,
    verified: true,
    status: "success",
    blockNumber,
    gasUsed,
    verifiedAt,
  };
}

type SignatureLookup = {
  status: SignatureStatus | null;
  /** True when at least one read errored rather than answering "not there". */
  errored: boolean;
};

/**
 * The Solana adapter confirms writes at "confirmed" (connection.confirmTransaction
 * in lib/web3/chain-adapter/solana.ts), so a signature is verified once the
 * cluster reports it at that level or beyond. getSignatureStatuses returns the
 * cluster's own confirmation level per signature; the connection's default
 * commitment plays no part in that call, so this comparison is the gate.
 * Requiring "finalized" instead would add the confirmed-to-finalized gap to
 * every Solana finalize for nothing the write path did not already accept.
 *
 * confirmationStatus is optional on SignatureStatus, and a node or proxy that
 * omits it would otherwise never satisfy this gate, leaving every Solana
 * execution unconfirmed until the reconciler called it dropped. `confirmations`
 * is the older, universally present signal: null means the transaction is
 * rooted, which is at or above "finalized". It is only consulted when
 * confirmationStatus is absent, so an explicit "processed" is never overridden.
 */
function reachedVerifyCommitment(status: SignatureStatus): boolean {
  if (status.confirmationStatus === undefined) {
    return status.confirmations === null;
  }
  return (
    status.confirmationStatus === "confirmed" ||
    status.confirmationStatus === "finalized"
  );
}

async function readSignatureStatus(
  connection: Connection,
  signature: string
): Promise<SignatureStatus | null> {
  const response = await connection.getSignatureStatuses([signature], {
    searchTransactionHistory: true,
  });
  return response.value[0] ?? null;
}

/**
 * A "processed" status with no error is a node that has not caught up to the
 * adapter's commitment yet, so it is re-asked like a null answer.
 */
function isDecisiveSignatureStatus(
  status: SignatureStatus | null
): status is SignatureStatus {
  return (
    status != null && (status.err != null || reachedVerifyCommitment(status))
  );
}

/**
 * Ask for the signature's status, repeatedly, until the cluster reports it at
 * or above the verification commitment, reports an execution error, or the
 * budget runs out.
 *
 * `searchTransactionHistory` matters: without it a node answers only from its
 * recent-status cache (about 150 slots, on the order of a minute). That serves
 * the finalize gate, which runs straight after the write, but would return
 * null for every signature the 24h reconciler re-reads, and the reconciler
 * settles a hash that stays absent as dropped.
 *
 * As in lookupReceipt, a null answer is followed by an explicit read against
 * the fallback endpoint. getSignatureStatuses resolves to a null entry for an
 * unknown signature rather than throwing, so `executeWithFailover` counts that
 * as a successful call and never moves off the primary. The primary for
 * solana-mainnet is a proxy that has served no transaction history for some
 * requests while answering others, and history is exactly the capability
 * searchTransactionHistory needs. Retry rounds do not cover that reliably:
 * every round asks the same endpoint and can get the same valid empty answer.
 */
async function lookupSignatureStatus(
  signature: string,
  manager: SolanaProviderManager,
  options: ReceiptLookupOptions = {}
): Promise<SignatureLookup> {
  const budgetMs = options.budgetMs ?? LOOKUP_BUDGET_MS;
  const retryDelayMs = options.retryDelayMs ?? LOOKUP_RETRY_DELAY_MS;
  const deadline = Date.now() + budgetMs;
  let errored = false;
  let firstRound = true;

  while (firstRound || Date.now() < deadline) {
    if (!firstRound) {
      await sleep(retryDelayMs);
    }
    firstRound = false;

    try {
      const status = await manager.executeWithFailover(
        (connection) => readSignatureStatus(connection, signature),
        "read"
      );
      if (isDecisiveSignatureStatus(status)) {
        return { status, errored: false };
      }
    } catch {
      errored = true;
    }

    const fallback = manager.getFallbackConnection();
    if (fallback) {
      try {
        const status = await readSignatureStatus(fallback, signature);
        if (isDecisiveSignatureStatus(status)) {
          return { status, errored: false };
        }
      } catch {
        errored = true;
      }
    }
  }

  return { status: null, errored };
}

async function verifySingleSolanaSignature(
  signature: string,
  chainId: number,
  manager: SolanaProviderManager,
  options: ReceiptLookupOptions = {}
): Promise<ReceiptVerificationResult> {
  const verifiedAt = new Date().toISOString();

  const { status, errored } = await lookupSignatureStatus(
    signature,
    manager,
    options
  );

  if (!status) {
    return {
      hash: signature,
      chainId,
      verified: false,
      status: errored ? "timeout" : "not_found",
      verifiedAt,
    };
  }

  if (status.err != null) {
    return {
      hash: signature,
      chainId,
      verified: false,
      status: "reverted",
      verifiedAt,
    };
  }

  return {
    hash: signature,
    chainId,
    verified: true,
    status: "success",
    verifiedAt,
  };
}

/**
 * Inline concurrency cap (no new dependency, matches the established
 * pattern in lib/mcp/validate-workflow-deep.ts). Order of `results` matches
 * `items`.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      const myIndex = cursor;
      cursor += 1;
      const item = items[myIndex];
      if (item === undefined) {
        break;
      }
      results[myIndex] = await worker(item);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, runWorker)
  );

  return results;
}

/** Fail-closed results for a chain no endpoint could be resolved for. */
function unreadableChainResults(
  chainId: number,
  group: { hash: string }[]
): ReceiptVerificationResult[] {
  const verifiedAt = new Date().toISOString();
  return group.map(({ hash }) => ({
    hash,
    chainId,
    verified: false,
    status: "timeout",
    verifiedAt,
  }));
}

/**
 * Independently re-verifies every claimed transaction hash against the
 * chain. Groups by chainId so each distinct chain only pays for one
 * provider manager, then verifies all hashes concurrently (capped).
 *
 * Solana chainIds are read through getSignatureStatuses rather than an EVM
 * receipt: a signature at or above the adapter's commitment with no error is
 * success, an execution error is reverted, and a signature the cluster does
 * not report is not_found. The same fail-closed budget applies, so an
 * unreadable signature is never verified.
 */
export async function verifyExecutionReceipts(
  hashes: { hash: string; chainId: number }[],
  scope: RpcScope,
  options: ReceiptLookupOptions = {}
): Promise<{ allVerified: boolean; results: ReceiptVerificationResult[] }> {
  if (hashes.length === 0) {
    return { allVerified: true, results: [] };
  }

  const groups = new Map<number, { hash: string; chainId: number }[]>();
  for (const entry of hashes) {
    const list = groups.get(entry.chainId) ?? [];
    list.push(entry);
    groups.set(entry.chainId, list);
  }

  const allResults: ReceiptVerificationResult[] = [];

  for (const [chainId, group] of groups) {
    if (isSolanaChain(chainId)) {
      const solanaManager = await buildSolanaVerificationManager(
        scope,
        chainId
      );
      if (!solanaManager) {
        allResults.push(...unreadableChainResults(chainId, group));
        continue;
      }
      const solanaResults = await mapWithConcurrency(
        group,
        VERIFY_CONCURRENCY_LIMIT,
        ({ hash }) =>
          verifySingleSolanaSignature(hash, chainId, solanaManager, options)
      );
      allResults.push(...solanaResults);
      continue;
    }

    const manager = await buildVerificationManager(scope, chainId);
    if (!manager) {
      allResults.push(...unreadableChainResults(chainId, group));
      continue;
    }

    const groupResults = await mapWithConcurrency(
      group,
      VERIFY_CONCURRENCY_LIMIT,
      ({ hash }) => verifySingleReceipt(hash, chainId, manager, options)
    );
    allResults.push(...groupResults);
  }

  return {
    allVerified: allResults.every((result) => result.verified),
    results: allResults,
  };
}

function describeStatus(status: ReceiptStatus): string {
  switch (status) {
    case "reverted":
      return "reverted on-chain";
    case "safe_inner_failure":
      return "Safe inner call failed (ExecutionFailure event)";
    case "not_found":
      return "receipt not found";
    case "timeout":
      return "RPC verification timed out";
    default:
      return status;
  }
}

/**
 * Human-readable summary of the failed entries in a verification result,
 * for persisting as the execution's error message. Wording is deliberately
 * stable ("reverted on-chain", "receipt not found", "verification timed
 * out") so lib/errors/classify.ts can route these into the right
 * errorCategory/errorType bucket.
 */
export function describeVerificationFailure(
  results: ReceiptVerificationResult[]
): string {
  const failed = results.filter((result) => !result.verified);
  if (failed.length === 0) {
    return "On-chain verification failed";
  }
  const parts = failed.map(
    (result) => `${result.hash} (${describeStatus(result.status)})`
  );
  return `On-chain verification failed for ${failed.length} transaction${
    failed.length > 1 ? "s" : ""
  }: ${parts.join(", ")}`;
}
