/**
 * Nonce Manager for KeeperHub Web3 Operations
 *
 * Provides distributed nonce management using a row-based TTL lock to prevent
 * nonce collisions between concurrent workflow executions on the same
 * (wallet_address, chain_id).
 *
 * Lock primitive: the wallet_locks row IS the lock. A row with locked_by != NULL
 * AND expires_at > NOW() is held; everything else is takeable. Acquire is an
 * atomic conditional UPSERT (INSERT ON CONFLICT DO NOTHING, then UPDATE WHERE
 * expired). Release clears the holder. The expires_at TTL is the safety net:
 * a crashed holder cannot wedge the wallet+chain forever.
 *
 * KEEP-344: replaces the previous pg_advisory_lock + dedicated-connection model,
 * which leaked locks indefinitely if the holding connection survived a missed
 * release path.
 */

import {
  and,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { ethers } from "ethers";
import { db } from "@/lib/db";
import {
  type BundleMiss,
  type BundlePublicCopy,
  type BundleRun,
  orgValueReservations,
  type PendingTransaction,
  pendingTransactions,
  walletLocks,
} from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";
import {
  ErrorCategory,
  logSystemWarn,
  logUserError,
  logWarn,
} from "@/lib/logging";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import { sleep } from "@/lib/sleep";
import {
  BUNDLE_PRE_RECORD_MS,
  BUNDLE_WINDOW_MARGIN_BLOCKS,
  confirmRow,
  copyAnswer,
  currentSendHashes,
  findMinedHash,
  historyHashes,
  LATE_BUNDLE_CHECK_MS,
  LONGEST_BUNDLE_HOLD_MS,
  livePublicCopy,
  livePublicCopySql,
  MAX_BUNDLE_RUNS,
  MAX_BUNDLE_WINDOW_MS,
  type MinedHash,
  PUBLIC_COPY_MISSES_TO_DROP,
  provedReplaced,
  type ReceiptView,
  SESSION_HISTORY_SCAN_MS,
  USER_COPY_HOLD_MAX_MS,
  USER_COPY_MISS_AFTER_BLOCKS,
  USER_COPY_MISS_GAP_MS,
  userCopyExpired,
  writeCopyCheck,
} from "@/lib/web3/bundles/bundle-history";
import { beforeDeadline } from "@/lib/web3/bundles/inclusion";
import { laggedMinedCount } from "@/lib/web3/nonce-use";
import { bundleEntryStep, sameBundleStep } from "@/lib/web3/send-mode";
import {
  firstInLine,
  joinWaitQueue,
  leaveWaitQueue,
  renewWaiter,
  type Waiter,
  walletLockMaxWaiters,
} from "@/lib/web3/wallet-lock-queue";

export type NonceSession = {
  walletAddress: string;
  chainId: number;
  executionId: string;
  currentNonce: number;
  // When the lock was taken; a bundle's pre-send budget runs from it.
  startedAt: Date;
  /**
   * Set once the lock can no longer be proved held: an extension found the row
   * taken by another execution, or the session outlived MAX_SESSION_TTLS and
   * the heartbeat gave up. From then on the nonces this session hands out are
   * not exclusive, and getNextNonce refuses to hand out any more.
   */
  lost?: boolean;
};

/**
 * Thrown by getNextNonce when the session can no longer prove it holds the
 * lock. Terminal for the session: the caller must not broadcast, and the
 * wallet+chain belongs to whoever holds the row now.
 */
export class NonceLockLostError extends Error {
  override readonly name = "NonceLockLostError" as const;

  constructor(
    session: Pick<NonceSession, "walletAddress" | "chainId" | "executionId">
  ) {
    super(
      `Nonce lock for ${session.walletAddress}:${session.chainId} is no longer held by ${session.executionId}; refusing to allocate a nonce.`
    );
  }
}

/** The advice after every Wallet is busy text; the per-workflow limit only when runs may wait at all. */
function walletBusyAdvice(mayWait: boolean): string {
  const waits = mayWait
    ? ", and at most one run of each workflow waits behind it"
    : "";
  return `A wallet sends one transaction at a time, a bundle step holds it until its bundle lands or its blocks pass${waits}. Send less often from this wallet, or spread the writes over more wallets; for a Block trigger, turn on "Skip if the previous run is still running".`;
}

/**
 * A bundle step holds the wallet and WALLET_LOCK_MAX_WAITERS runs or writes already wait behind it on this
 * chain, or a run of the same workflow does: this one fails at once, before anything is sent.
 */
export class WalletBusyError extends Error {
  override readonly name = "WalletBusyError" as const;

  constructor(
    walletAddress: string,
    chainId: number,
    maxWaiters: number,
    reason: "full" | "workflow-waiting" = "full"
  ) {
    let busy: string;
    if (reason === "workflow-waiting") {
      busy = `a run of this workflow already waits to send from ${walletAddress} on chain ${chainId}`;
    } else if (maxWaiters === 0) {
      busy = `no run or write may wait to send from ${walletAddress} on chain ${chainId}`;
    } else {
      busy = `${walletAddress} already has ${maxWaiters} ${maxWaiters === 1 ? "run or write" : "runs or writes"} waiting to send on chain ${chainId}`;
    }
    super(
      `Wallet is busy: ${busy} while a bundle step holds it, so nothing was sent. ${walletBusyAdvice(maxWaiters > 0)}`
    );
  }
}

/** The lock was still taken at the caller's wait limit: nothing was sent. */
export class NonceLockWaitEndedError extends Error {
  override readonly name = "NonceLockWaitEndedError" as const;
}

/**
 * What the heartbeat needs from a session. It exists from the moment the lock
 * is held (before the chain reads that size the session) and is grown into
 * the NonceSession the caller receives, so `lost` lands on the object they
 * hold.
 */
type LockLease = Pick<
  NonceSession,
  "walletAddress" | "chainId" | "executionId" | "lost"
>;

/**
 * The session's chain reads, plus which endpoint answered the last one.
 *
 * executeWithFailover switches endpoint on a throw or a timeout, so two reads
 * in the same session can be answered by different nodes holding different
 * mempools. The reconciler has to know when that happened: "not in the
 * mempool" is only evidence that a transaction dropped if the node that
 * answered is the same one whose nonce we are reconciling against.
 */
type SessionReader = {
  read: <T>(operation: (provider: ethers.Provider) => Promise<T>) => Promise<T>;
  /** The provider that served the most recent read. */
  lastEndpoint: () => ethers.Provider | null;
};

/**
 * Route the session's chain reads through the failover manager when one is
 * given, so they get the same per-attempt timeout and fallback as every other
 * RPC call. A bare provider is still accepted for callers that hold one.
 */
function chainReader(
  rpc: RpcProviderManager | ethers.Provider,
  deadline?: number
): SessionReader {
  // Past the deadline a read is abandoned (DeadlinePassedError), as an unreadable one.
  const bounded = <T>(work: Promise<T>): Promise<T> =>
    deadline === undefined ? work : beforeDeadline(work, deadline);
  if ("executeWithFailover" in rpc) {
    let lastEndpoint: ethers.Provider | null = null;
    return {
      read: (operation) =>
        bounded(
          rpc.executeWithFailover((provider) => {
            // The provider handed to the attempt that resolves is the one that
            // answered, so recording it on every attempt leaves the winner.
            lastEndpoint = provider;
            return operation(provider);
          }, "read")
        ),
      lastEndpoint: () => lastEndpoint,
    };
  }
  return {
    read: (operation) => bounded(operation(rpc)),
    lastEndpoint: () => rpc,
  };
}

/** The platform's endpoints for a bundle row's verdicts could not be set up: that row is left pending. */
class VerdictReaderUnavailableError extends Error {
  override readonly name = "VerdictReaderUnavailableError" as const;
}

/** chainReader on endpoints built on the first read only, so a session with no bundle row never builds them. */
function lazyChainReader(
  build: () => Promise<RpcProviderManager>,
  deadline?: number
): SessionReader {
  let built: Promise<SessionReader> | undefined;
  let current: SessionReader | undefined;
  return {
    read: async (operation) => {
      built ??= (
        deadline === undefined ? build() : beforeDeadline(build(), deadline)
      ).then(
        (rpc) => {
          current = chainReader(rpc, deadline);
          return current;
        },
        () => {
          throw new VerdictReaderUnavailableError(
            "The platform's endpoints for this chain could not be set up"
          );
        }
      );
      return await (await built).read(operation);
    },
    lastEndpoint: () => current?.lastEndpoint() ?? null,
  };
}

// Extensions per TTL. At four, an extension lands every quarter of the TTL,
// so a lock survives two consecutive failed extensions with a quarter of the
// TTL still to run. The third failure is the knife edge, not the margin: the
// fourth beat falls due exactly when expires_at passes.
const HEARTBEATS_PER_TTL = 4;

// Beats stop after this many TTLs, so a session that never ends cannot renew
// the lock forever. At the default 300s TTL that caps the beating at 25
// minutes and the lock itself at 30 - the same bound the stale-execution
// reaper applies to workflow executions. The withdraw route has no reaper at
// all (its execution ids are not workflow_executions rows), so for that path
// this is the only upper bound there is.
const MAX_SESSION_TTLS = 5;

/** How a session waits for the lock, and how long its chain reads under the lock may take. */
export type SessionOptions = { waitUntil?: number; readBudgetMs?: number };

export type ValidationResult = {
  valid: boolean;
  chainNonce: number;
  pendingCount: number;
  reconciledCount: number;
  warnings: string[];
};

export type NonceManagerOptions = {
  lockTtlMs?: number;
  maxLockRetries?: number;
  lockRetryDelayMs?: number;
};

const DEFAULT_OPTIONS: Required<NonceManagerOptions> = {
  // One failover-wrapped RPC call is bounded at 3 attempts x 30s timeout plus
  // 1s + 2s backoff = 93s per endpoint, 186s for a primary-then-fallback
  // round (lib/rpc/providers DEFAULT_MAX_RETRIES / DEFAULT_TIMEOUT_MS), and a
  // write issues several such calls (fee reads, estimateGas, broadcast,
  // reconcile, receipt wait). With the primary down a single write can hold
  // the lock for well over this TTL, so the TTL is not sized to outlast a
  // write. The heartbeat extends expires_at every lockTtlMs / 4 while the
  // session is open, so the TTL bounds a holder that stopped beating: one
  // whose process died, or one that hit MAX_SESSION_TTLS. Those two together
  // bound how long any holder can wedge the wallet+chain at
  // (MAX_SESSION_TTLS + 1) x lockTtlMs.
  lockTtlMs: 300_000,
  // 600 * 200ms = 120s acquire budget, in wall-clock time (a retry every
  // 200ms, slower behind a bundle): how long a waiter tolerates a live holder before failing
  // with the saturation error below. It covers a
  // healthy write (seconds) many times over but not a write riding out RPC
  // failover (several 186s rounds); a waiter then fails loudly rather than
  // sharing the holder's nonce. The TTL bounds *dead* holders; the retry
  // budget bounds the wait for *live* ones. A bundle holder extends the wait
  // (see holdWaitEnd); the TTL outlives any bundle window a dead holder left.
  maxLockRetries: 600,
  lockRetryDelayMs: 200,
};

// Past the longest end of a bundle hold, so a waiter outlasts it.
const BUNDLE_WAIT_MARGIN_MS = 8000;

// What a waiter already used of its longer waits: one behind a bundle, one behind a holder preparing;
// queuedFor: the holder a queued waiter's wait was last extended for.
type HoldWait = { extended: boolean; preparing: boolean; queuedFor?: string };

/** The live holder as a failed take read it, and whether it recorded a pending bundle row under this lock. */
type LockHolder = { lockedBy: string; lockedAt: number; bundle: boolean };

// The holder's lock row as a failed take read it, while live.
type LiveLock = { lockedBy: string; lockedAt: number };

// Behind a bundle the wallet frees at a block at the earliest: one check every quarter slot.
export const BUNDLE_WAITER_POLL_MS = 3000;

// How often a waiter re-reads whether the same live holder recorded a bundle row.
export const HOLDER_BUNDLE_CHECK_MS = 1000;

/**
 * The pause before the next take: behind a bundle 50-100 % of BUNDLE_WAITER_POLL_MS, else the retry
 * delay within 10 %, so waiters freed by one release do not retry in step.
 */
function lockPauseMs(
  retryDelayMs: number,
  holder: LockHolder | undefined
): number {
  return holder?.bundle
    ? BUNDLE_WAITER_POLL_MS * (0.5 + Math.random() / 2)
    : retryDelayMs * (0.9 + Math.random() / 5);
}

type Head = { number: number; baseFee: bigint | null };

/** The reads a public copy's reconcile uses. */
type CopyReads = {
  // The session's reads (the user's RPC, when set); verdicts read verdictReader.
  reader: SessionReader;
  verdictReader: SessionReader;
  nonceEndpoint: ethers.Provider | null;
  userRpc: boolean;
  readMinedNonce: () => Promise<number | null>;
  // The latest block's number and base fee on the platform's endpoints (verdictReader); null when unreadable.
  readHead: () => Promise<Head | null>;
  historyVerdict: (
    tx: PendingTransaction,
    current: readonly string[]
  ) => Promise<{ mined?: MinedHash; replaced: boolean }>;
};

/** Whether the session reaches the organization's own endpoints (a bare provider does not). */
function readsUserRpc(rpc: RpcProviderManager | ethers.Provider): boolean {
  return (
    "usesUserRpc" in rpc &&
    typeof rpc.usesUserRpc === "function" &&
    rpc.usesUserRpc()
  );
}

/** Whether the organization keeps the chain on its own endpoints, so verdicts must not read KeeperHub's. */
function keepsOwnRpcOnly(rpc: RpcProviderManager | ethers.Provider): boolean {
  return (
    "ownRpcOnly" in rpc &&
    typeof rpc.ownRpcOnly === "function" &&
    rpc.ownRpcOnly()
  );
}

/** KeeperHub's endpoints for a chain (never the organization's own); loaded on use, as it pulls in the RPC engine. */
async function platformRpc(chainId: number): Promise<RpcProviderManager> {
  const { PlatformRpcPurpose, platformScope, rpc } = await import(
    "@/lib/rpc/engine"
  );
  const client = await rpc.evm(
    platformScope(PlatformRpcPurpose.SEND_CHECK),
    chainId
  );
  return client.manager;
}

type BundleWindowState = "open" | "closed" | "unreadable";

async function bundleWindowState(
  tx: PendingTransaction,
  now: number,
  readLatestBlock: () => Promise<number | null>
): Promise<BundleWindowState> {
  const sentAt = tx.submittedAt?.getTime() ?? 0;
  if (tx.lastTargetBlock === null || now - sentAt >= MAX_BUNDLE_WINDOW_MS) {
    return "closed";
  }
  const latest = await readLatestBlock();
  if (latest === null) {
    return "unreadable";
  }
  return latest <= tx.lastTargetBlock + BUNDLE_WINDOW_MARGIN_BLOCKS
    ? "open"
    : "closed";
}

/**
 * Store the key a bundle was recorded at on its value reservation, so the
 * daily cap counts it by that row (value-ledger's linkedRowCounts). Run in the
 * record's transaction, and by a replay for its own reservation. A reservation
 * already linked elsewhere, or released, is never linked: false, and nothing
 * changes. A backstop: the run's value lease never asks for that.
 */
export async function linkBundleReservation(
  reservationId: string,
  key: { chainId: number; walletAddress: string; nonce: number },
  executor: Pick<typeof db, "update"> = db
): Promise<boolean> {
  const walletAddress = key.walletAddress.toLowerCase();
  const linked = await executor
    .update(orgValueReservations)
    .set({
      bundleChainId: key.chainId,
      bundleWalletAddress: walletAddress,
      bundleNonce: key.nonce,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(orgValueReservations.id, reservationId),
        ne(orgValueReservations.status, "released"),
        or(
          isNull(orgValueReservations.bundleNonce),
          and(
            eq(orgValueReservations.bundleChainId, key.chainId),
            eq(orgValueReservations.bundleWalletAddress, walletAddress),
            eq(orgValueReservations.bundleNonce, key.nonce)
          )
        )
      )
    )
    .returning({ id: orgValueReservations.id });
  return linked.length > 0;
}

export class NonceManager {
  private readonly lockTtlMs: number;
  private readonly maxLockRetries: number;
  private readonly lockRetryDelayMs: number;
  private readonly heartbeats = new Map<
    LockLease,
    ReturnType<typeof setInterval>
  >();

  constructor(options: NonceManagerOptions = {}) {
    this.lockTtlMs = options.lockTtlMs ?? DEFAULT_OPTIONS.lockTtlMs;
    this.maxLockRetries =
      options.maxLockRetries ?? DEFAULT_OPTIONS.maxLockRetries;
    this.lockRetryDelayMs =
      options.lockRetryDelayMs ?? DEFAULT_OPTIONS.lockRetryDelayMs;
  }

  /**
   * Start a nonce session for workflow execution.
   * 1. Acquires distributed lock (row-based, with TTL)
   * 2. Starts the heartbeat that keeps the lock alive while the session is open
   * 3. Fetches nonce from chain (source of truth)
   * 4. Validates and reconciles pending transactions
   */
  async startSession(
    walletAddress: string,
    chainId: number,
    executionId: string,
    rpc: RpcProviderManager | ethers.Provider,
    // waitUntil: stop waiting for the lock at this epoch ms (NonceLockWaitEndedError).
    // readBudgetMs: chain reads under the lock end this long after it is taken (DeadlinePassedError).
    options: SessionOptions = {}
  ): Promise<{ session: NonceSession; validation: ValidationResult }> {
    const normalizedAddress = walletAddress.toLowerCase();

    await this.acquireLock(
      normalizedAddress,
      chainId,
      executionId,
      options.waitUntil
    );
    const lockedAt = new Date();
    const readDeadline =
      options.readBudgetMs === undefined
        ? undefined
        : lockedAt.getTime() + options.readBudgetMs;
    const reader = chainReader(rpc, readDeadline);

    const lease: LockLease = {
      walletAddress: normalizedAddress,
      chainId,
      executionId,
      lost: false,
    };
    this.startHeartbeat(lease);

    try {
      // Fetch nonce from chain (source of truth)
      const chainNonce = await reader.read((provider) =>
        provider.getTransactionCount(normalizedAddress, "pending")
      );
      // Every reconciliation verdict below is relative to this nonce, so it is
      // only sound on the node that produced it.
      const nonceEndpoint = reader.lastEndpoint();

      // Reconcile pending rows against chain state BEFORE computing safeNonce
      // so future-nonce phantom rows (broadcast failed / evicted from mempool)
      // don't poison the max-nonce read below and permanently widen the gap.
      const userRpc = readsUserRpc(rpc);
      const validation = await this.validateAndReconcile(
        normalizedAddress,
        chainId,
        chainNonce,
        reader,
        nonceEndpoint,
        {
          userRpc,
          ...(userRpc &&
            !keepsOwnRpcOnly(rpc) && {
              verdictReader: lazyChainReader(
                () => platformRpc(chainId),
                readDeadline
              ),
            }),
        }
      );

      // Advance past any in-flight nonces still pending after reconciliation
      const maxDbPending = await db
        .select({ maxNonce: sql<number>`max(${pendingTransactions.nonce})` })
        .from(pendingTransactions)
        .where(
          and(
            eq(pendingTransactions.walletAddress, normalizedAddress),
            eq(pendingTransactions.chainId, chainId),
            eq(pendingTransactions.status, "pending")
          )
        );
      const maxPendingNonce: number | null = maxDbPending[0]?.maxNonce ?? null;
      const safeNonce =
        maxPendingNonce === null
          ? chainNonce
          : Math.max(chainNonce, maxPendingNonce + 1);

      // Same object as the lease, so the heartbeat keeps writing to what the
      // caller holds.
      const session: NonceSession = Object.assign(lease, {
        currentNonce: safeNonce,
        startedAt: lockedAt,
      });

      console.log(
        `[NonceManager] Session started for ${normalizedAddress}:${chainId}, ` +
          `nonce=${safeNonce}, chainNonce=${chainNonce}, execution=${executionId}`
      );

      if (validation.warnings.length > 0) {
        logWarn("[NonceManager] Validation warnings", {
          warnings: validation.warnings.join("; "),
        });
      }

      return { session, validation };
    } catch (error) {
      // Release lock on setup failure so the wallet isn't held by a session
      // that never actually started.
      this.stopHeartbeat(lease);
      await this.releaseLock(normalizedAddress, chainId, executionId);
      throw error;
    }
  }

  /**
   * Validate pending transactions and reconcile with chain state.
   * Called at workflow start before any transactions are executed.
   */
  private async validateAndReconcile(
    walletAddress: string,
    chainId: number,
    chainNonce: number,
    reader: SessionReader,
    nonceEndpoint: ethers.Provider | null,
    // userRpc: the session reads through the user's own RPC, so it may count a user-RPC copy missing.
    // verdictReader: the platform's endpoints, for the bundle verdicts below when the session reads the user's.
    options: { userRpc: boolean; verdictReader?: SessionReader } = {
      userRpc: false,
    }
  ): Promise<ValidationResult> {
    const warnings: string[] = [];
    let reconciledCount = 0;

    // Pending rows, plus recent dropped bundles below the chain nonce: their
    // signed transactions may have been mined after the run gave up on them.
    const rows = await db
      .select()
      .from(pendingTransactions)
      .where(
        and(
          eq(pendingTransactions.walletAddress, walletAddress),
          eq(pendingTransactions.chainId, chainId),
          or(
            eq(pendingTransactions.status, "pending"),
            and(
              eq(pendingTransactions.status, "dropped"),
              lt(pendingTransactions.nonce, chainNonce),
              ne(pendingTransactions.bundleRuns, sql`'[]'::jsonb`),
              gt(
                pendingTransactions.submittedAt,
                new Date(Date.now() - LATE_BUNDLE_CHECK_MS)
              )
            )
          )
        )
      )
      .orderBy(pendingTransactions.nonce);
    const now = Date.now();
    const scan = (hashes: readonly string[], deadline?: number) =>
      this.scanReceipts(hashes, reader, nonceEndpoint, deadline);
    // A bundle row's verdicts (mined with which hash, replaced) decide what its value reservation counts, so
    // with the user's RPC they read the platform's endpoints: a hostile RPC must not hide a landing.
    const verdictReader = options.verdictReader ?? reader;
    // The node the verdicts are anchored to: the chain nonce's, or on the platform the mined count's.
    let verdictAnchor: ethers.Provider | null = options.verdictReader
      ? null
      : nonceEndpoint;
    const verdictScan = (hashes: readonly string[], deadline?: number) =>
      this.scanReceipts(hashes, verdictReader, verdictAnchor, deadline);
    // History scans run under the lock, so they share one budget.
    const historyDeadline = now + SESSION_HISTORY_SCAN_MS;
    // The pending count includes a leaked bundle tx still in the mempool, so `replaced`
    // needs the nonce endpoint's lagged mined count: read once, before any scan.
    let minedNonce: Promise<number | null> | undefined;
    const readMinedNonce = (): Promise<number | null> => {
      minedNonce ??= verdictReader
        .read(async (provider) => ({
          provider,
          count: await laggedMinedCount(provider, walletAddress),
        }))
        .then(({ provider, count }) => {
          if (options.verdictReader) {
            verdictAnchor = provider;
            return count;
          }
          return provider === nonceEndpoint ? count : null;
        })
        .catch(() => null);
      return minedNonce;
    };
    // `replaced` by the sweep's rule (provedReplaced). `current` (a pending row's own
    // send, at most one bundle's hashes) is read outside the budget.
    const historyVerdict = async (
      tx: PendingTransaction,
      current: readonly string[] = []
    ): Promise<{ mined?: MinedHash; replaced: boolean }> => {
      const minedCount = await readMinedNonce();
      const first = await verdictScan(current);
      if (first.mined) {
        return { mined: first.mined, replaced: false };
      }
      const scanned = await verdictScan(
        historyHashes(tx, now).filter((hash) => !current.includes(hash)),
        historyDeadline
      );
      return {
        mined: scanned.mined,
        replaced: provedReplaced({
          scanComplete: scanned.complete,
          nonceEndpointOnly:
            first.nonceEndpointOnly && scanned.nonceEndpointOnly,
          minedCount,
          nonce: tx.nonce,
          submittedAt: tx.submittedAt,
          now,
        }),
      };
    };
    const pending: PendingTransaction[] = [];
    for (const tx of rows) {
      if (tx.status !== "dropped") {
        pending.push(tx);
        continue;
      }
      // A dropped bundle below the chain nonce: mined late, or the nonce went
      // to something else. An unfinished scan leaves it for the sweep.
      try {
        const { mined, replaced } = await historyVerdict(tx);
        if (mined) {
          await this.confirmMined(tx, mined, verdictReader, "dropped");
          reconciledCount += 1;
        } else if (replaced) {
          await this.updateRow(tx, { status: "replaced" }, "dropped");
          reconciledCount += 1;
        }
      } catch {
        // Its nonce is already used; a failed read must not stop the session.
        warnings.push(
          `Dropped bundle at nonce ${tx.nonce} could not be checked; left for the sweep`
        );
      }
    }

    // One block read per session, and a failed one leaves bundle rows pending.
    let latestBlock: Promise<number | null> | undefined;
    const readLatestBlock = (): Promise<number | null> => {
      latestBlock ??= reader
        .read((provider) => provider.getBlockNumber())
        .catch(() => null);
      return latestBlock;
    };

    // One latest-block read per session for the user-RPC copy rules, on the platform (a user's RPC could skew it);
    // a failed one counts no miss.
    let head: Promise<Head | null> | undefined;
    const readHead = (): Promise<Head | null> => {
      head ??= (async () => {
        try {
          const block = await verdictReader.read((provider) =>
            provider.getBlock("latest")
          );
          return block
            ? { number: block.number, baseFee: block.baseFeePerGas ?? null }
            : null;
        } catch {
          return null;
        }
      })();
      return head;
    };

    for (const tx of pending) {
      try {
        // Before the nonce checks: the "pending" count includes our own pooled copy.
        const copy = livePublicCopy(tx);
        // A user-RPC copy keeps its rules past the day: checkUserCopy releases it then.
        if (
          copy &&
          ((tx.submittedAt?.getTime() ?? 0) > now - LATE_BUNDLE_CHECK_MS ||
            copy.via === "user")
        ) {
          const settled = await this.reconcilePublicCopy(tx, copy, {
            reader,
            verdictReader,
            nonceEndpoint,
            userRpc: options.userRpc,
            readMinedNonce,
            readHead,
            historyVerdict,
          });
          warnings.push(...settled.warnings);
          reconciledCount += settled.reconciled ? 1 : 0;
          continue;
        }
        if (tx.nonce < chainNonce && tx.bundleRuns.length > 0) {
          const { mined, replaced } = await historyVerdict(
            tx,
            currentSendHashes(tx)
          );
          if (mined) {
            await this.confirmMined(tx, mined, verdictReader);
          } else if (replaced) {
            await this.updateRow(tx, { status: "replaced" });
            warnings.push(
              `Transaction ${tx.txHash} (nonce ${tx.nonce}) was replaced or dropped`
            );
          } else {
            // Still in a mempool, missed by a lagging node or not scanned in time: the sweep re-checks it.
            await this.updateRow(tx, { status: "dropped" });
            warnings.push(
              `Transaction ${tx.txHash} (nonce ${tx.nonce}) not proved mined or replaced; marked dropped for a later receipt check`
            );
          }
          reconciledCount += 1;
          continue;
        }
        if (tx.nonce < chainNonce) {
          const { mined } = await scan([tx.txHash]);
          if (mined) {
            await this.confirmMined(tx, mined, reader);
          } else {
            await this.updateRow(tx, { status: "replaced" });
            warnings.push(
              `Transaction ${tx.txHash} (nonce ${tx.nonce}) was replaced or dropped`
            );
          }
          reconciledCount += 1;
          continue;
        }

        // A bundle is never in the public mempool: inside its window "not
        // found" says nothing, so the row stays pending.
        if (tx.lastTargetBlock !== null) {
          const window = await bundleWindowState(tx, now, readLatestBlock);
          if (window === "open") {
            warnings.push(
              `Bundle ${tx.txHash} (nonce ${tx.nonce}) left pending until block ${tx.lastTargetBlock}`
            );
            continue;
          }
          if (window === "unreadable") {
            warnings.push(
              `Bundle ${tx.txHash} (nonce ${tx.nonce}) left pending: the latest block could not be read`
            );
            continue;
          }
          // Nothing is mined at this nonce yet by the nonce endpoint; one a block
          // behind can miss a bundle in its last target, so read its hashes.
          const { mined } = await verdictScan(currentSendHashes(tx));
          if (mined) {
            await this.confirmMined(tx, mined, verdictReader);
          } else {
            // Never in a mempool, so no mempool read: the window passed unmined.
            await this.updateRow(tx, { status: "dropped" });
            warnings.push(
              `Bundle ${tx.txHash} (nonce ${tx.nonce}) not included by block ${tx.lastTargetBlock}, marked dropped`
            );
          }
          reconciledCount += 1;
          continue;
        }

        // Seen only as the transaction asked for; another answer is unclear and leaves the row pending.
        const mempoolTx = copyAnswer(
          await reader.read((provider) => provider.getTransaction(tx.txHash)),
          tx.txHash
        );
        const sameEndpoint =
          mempoolTx === false && reader.lastEndpoint() === nonceEndpoint;
        const future = tx.nonce > chainNonce;

        if (mempoolTx === true) {
          warnings.push(
            future
              ? `Future-nonce tx ${tx.txHash} (nonce ${tx.nonce} > chain nonce ${chainNonce}) ` +
                  "still in mempool, queued behind predecessors"
              : `Transaction ${tx.txHash} (nonce ${tx.nonce}) still pending in mempool ` +
                  `since ${tx.submittedAt?.toISOString()}`
          );
        } else if (sameEndpoint) {
          // Not in the mempool (broadcast failed or evicted): reap it so the
          // nonce is handed out again.
          await this.updateRow(tx, { status: "dropped" });
          warnings.push(
            future
              ? `Future-nonce tx ${tx.txHash} (nonce ${tx.nonce} > chain nonce ${chainNonce}) ` +
                  "not in mempool, marked dropped"
              : `Transaction ${tx.txHash} (nonce ${tx.nonce}) dropped from mempool`
          );
          reconciledCount += 1;
        } else if (mempoolTx === undefined) {
          // The node answered with another transaction: that proves nothing either way.
          warnings.push(
            `Transaction ${tx.txHash} (nonce ${tx.nonce}): the RPC answered with a different transaction; ` +
              "left pending rather than treated as dropped"
          );
        } else {
          // A node that never saw the broadcast reports every transaction as
          // absent. Dropping the row on that answer hands nonce N straight back
          // out, so leave it pending and let safeNonce step past it.
          warnings.push(
            future
              ? `Future-nonce tx ${tx.txHash} (nonce ${tx.nonce} > chain nonce ${chainNonce}) ` +
                  "not found, but a different RPC endpoint answered than the one that " +
                  "gave us the chain nonce; left pending rather than treated as dropped"
              : `Transaction ${tx.txHash} (nonce ${tx.nonce}) not found, but a different ` +
                  "RPC endpoint answered than the one that gave us the chain nonce; " +
                  "left pending rather than treated as dropped"
          );
        }
      } catch (error) {
        // The platform's endpoints for a bundle row's verdicts could not be set up: that row waits, the send goes on.
        if (!(error instanceof VerdictReaderUnavailableError)) {
          throw error;
        }
        warnings.push(
          `Bundle row at nonce ${tx.nonce} left pending: the platform's endpoints could not be read`
        );
      }
    }

    const remainingPending = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(pendingTransactions)
      .where(
        and(
          eq(pendingTransactions.walletAddress, walletAddress),
          eq(pendingTransactions.chainId, chainId),
          eq(pendingTransactions.status, "pending")
        )
      );

    return {
      valid: warnings.length === 0,
      chainNonce,
      pendingCount: remainingPending[0]?.count ?? 0,
      reconciledCount,
      warnings,
    };
  }

  /**
   * A public-copy row stays pending until the mined count passes it, then is confirmed with its mined hash or
   * marked replaced (provedReplaced). Only the sweep's miss count drops it.
   */
  private async reconcilePublicCopy(
    tx: PendingTransaction,
    copy: BundlePublicCopy,
    reads: CopyReads
  ): Promise<{ reconciled: boolean; warnings: string[] }> {
    const publicHash = copy.hash;
    const minedCount = await reads.readMinedNonce();
    if (minedCount === null || minedCount <= tx.nonce) {
      if (
        copy.via === "user" &&
        (await this.checkUserCopy(tx, copy, reads, minedCount !== null))
      ) {
        return {
          reconciled: true,
          warnings: [
            `Public copy ${publicHash} (nonce ${tx.nonce}) sent through the user's RPC was released; nonce freed`,
          ],
        };
      }
      return {
        reconciled: false,
        warnings: [
          `Public copy ${publicHash} (nonce ${tx.nonce}) not mined yet; left pending`,
        ],
      };
    }
    const { mined, replaced } = await reads.historyVerdict(
      tx,
      currentSendHashes(tx)
    );
    if (mined) {
      await this.confirmMined(tx, mined, reads.verdictReader);
      return { reconciled: true, warnings: [] };
    }
    if (replaced) {
      // Guarded on the row read: a sweep or session that changed it meanwhile wins.
      if (
        await this.updateRow(tx, { status: "replaced" }, "pending", tx.txHash)
      ) {
        await this.settleEndedCopy(tx, "public-copy-replaced");
      }
      return {
        reconciled: true,
        warnings: [
          `Public copy ${publicHash} (nonce ${tx.nonce}) was replaced`,
        ],
      };
    }
    return {
      reconciled: false,
      warnings: [
        `Public copy ${publicHash} (nonce ${tx.nonce}): nonce used, but none of its hashes found yet; left pending`,
      ],
    };
  }

  /**
   * A user-RPC copy whose nonce is not mined: seen, it is marked out; a clear no from the user's nonce node counts
   * a miss (one per USER_COPY_MISS_GAP_MS, see copyMissCounts). At the miss limit, expired (userCopyExpired) or
   * LATE_BUNDLE_CHECK_MS after its send, the row drops (true), unless the platform's endpoints see it; unreadable,
   * they wait, but past the day count as not seen. Seen there, it is kept until USER_COPY_HOLD_MAX_MS after its
   * send. Never with the mined count unreadable (past the day it may be read on the session's nonce node). Past the
   * day the run is left to the reconciler's day rule (Error).
   */
  private async checkUserCopy(
    tx: PendingTransaction,
    copy: BundlePublicCopy,
    reads: CopyReads,
    countOnNonceNode: boolean
  ): Promise<boolean> {
    const now = Date.now();
    let seen: boolean | undefined;
    try {
      seen = copyAnswer(
        await reads.reader.read((provider) =>
          provider.getTransaction(copy.hash)
        ),
        copy.hash
      );
    } catch {
      // Unclear: neither seen nor missing.
    }
    const clearNo =
      seen === false && reads.reader.lastEndpoint() === reads.nonceEndpoint;
    const pastDay = now - copy.at >= LATE_BUNDLE_CHECK_MS;
    // Past the hold it is released like a plain public copy, even while the platform sees it pending.
    const pastHold = now - copy.at >= USER_COPY_HOLD_MAX_MS;
    // Without the user's RPC the session reads the platform's endpoints.
    const platformSeen = seen === true && !reads.userRpc;
    if (
      seen === true &&
      (copy.accepted !== true ||
        (copy.misses ?? 0) > 0 ||
        (platformSeen && copy.platformSeen !== true))
    ) {
      await writeCopyCheck(tx, {
        accepted: true,
        misses: 0,
        ...(platformSeen && { platformSeen: true as const }),
      });
    }
    // The nonce may be used already: nothing drops on an unreadable count.
    if (
      (platformSeen && !pastHold) ||
      !(
        countOnNonceNode ||
        (pastDay && (await this.nonceUnusedOnReader(tx, reads)))
      )
    ) {
      return false;
    }
    const missing =
      clearNo &&
      reads.userRpc &&
      now - (copy.missedAt ?? copy.at) >= USER_COPY_MISS_GAP_MS &&
      (await this.copyMissCounts(copy, reads));
    const misses = seen === true ? 0 : (copy.misses ?? 0) + (missing ? 1 : 0);
    const drop =
      pastDay ||
      userCopyExpired(
        seen === true ? { ...copy, accepted: true } : copy,
        now
      ) ||
      misses >= PUBLIC_COPY_MISSES_TO_DROP;
    if (!(missing || drop)) {
      return false;
    }
    if (drop) {
      const onPlatform = pastHold
        ? false
        : await this.platformSeesCopy(copy.hash, reads);
      // Seen on the platform: it holds its nonce like any public copy. Unclear: left for later, until the day.
      if (onPlatform === true) {
        await writeCopyCheck(tx, {
          accepted: true,
          platformSeen: true,
          misses: 0,
        });
      }
      if (onPlatform === true || (onPlatform === undefined && !pastDay)) {
        return false;
      }
    }
    const updated = await writeCopyCheck(tx, {
      ...(missing && { misses, missedAt: now }),
      drop,
    });
    if (!(drop && updated)) {
      return false;
    }
    if (!pastDay) {
      await this.settleEndedCopy(tx, "public-copy-dropped");
    }
    return true;
  }

  /**
   * Whether a clear no counts as a miss: never while the latest base fee is above the copy's signed max fee
   * (it may be parked in pools), nor for an accepted copy before USER_COPY_MISS_AFTER_BLOCKS after its send.
   */
  private async copyMissCounts(
    copy: BundlePublicCopy,
    reads: CopyReads
  ): Promise<boolean> {
    const head = await reads.readHead();
    if (!head) {
      return false;
    }
    if (
      copy.maxFee !== undefined &&
      head.baseFee !== null &&
      head.baseFee > BigInt(copy.maxFee)
    ) {
      return false;
    }
    return (
      copy.accepted !== true ||
      copy.block === undefined ||
      head.number >= copy.block + USER_COPY_MISS_AFTER_BLOCKS
    );
  }

  /** The mined count on the session's nonce node does not pass the row's nonce; false when unreadable. */
  private async nonceUnusedOnReader(
    tx: PendingTransaction,
    reads: CopyReads
  ): Promise<boolean> {
    try {
      const count = await reads.reader.read((provider) =>
        laggedMinedCount(provider, tx.walletAddress)
      );
      return (
        reads.reader.lastEndpoint() === reads.nonceEndpoint && count <= tx.nonce
      );
    } catch {
      return false;
    }
  }

  /** Whether the platform's endpoints know the copy, before a user-RPC copy drops; undefined when unreadable. */
  private async platformSeesCopy(
    hash: string,
    reads: CopyReads
  ): Promise<boolean | undefined> {
    let seen: boolean | undefined;
    try {
      seen = copyAnswer(
        await reads.verdictReader.read((provider) =>
          provider.getTransaction(hash)
        ),
        hash
      );
    } catch {
      return;
    }
    return seen;
  }

  /**
   * Receipt reads of these hashes, newest first, one each. `nonceEndpointOnly`
   * says every read was answered by the endpoint the chain nonce came from.
   */
  private async scanReceipts(
    hashes: readonly string[],
    reader: SessionReader,
    nonceEndpoint: ethers.Provider | null,
    deadline?: number
  ): Promise<{
    mined?: MinedHash;
    nonceEndpointOnly: boolean;
    complete: boolean;
  }> {
    let nonceEndpointOnly = true;
    const { mined, complete } = await findMinedHash(
      hashes,
      async (hash) => {
        const receipt = await reader.read((provider) =>
          provider.getTransactionReceipt(hash)
        );
        nonceEndpointOnly &&= reader.lastEndpoint() === nonceEndpoint;
        return receipt;
      },
      deadline
    );
    return { mined, nonceEndpointOnly, complete };
  }

  // Confirm with the mined hash; a not landed bundle mined late settles its run.
  private async confirmMined(
    tx: PendingTransaction,
    mined: MinedHash,
    reader: SessionReader,
    fromStatus?: "dropped"
  ): Promise<void> {
    const confirmed = await confirmRow(tx, mined.hash, fromStatus);
    if (!confirmed || tx.bundleRuns.length === 0) {
      return;
    }
    try {
      // Loaded on use: it pulls in server-only modules other importers do not need.
      const { settleLateLanding } = await import(
        "@/lib/web3/bundles/late-landing"
      );
      await settleLateLanding(
        tx.bundleRuns,
        tx.chainId,
        mined,
        (chainId, hash): Promise<ReceiptView> =>
          chainId === tx.chainId
            ? reader.read((provider) => provider.getTransactionReceipt(hash))
            : Promise.resolve(null),
        (block) => reader.read((provider) => provider.getBlock(block))
      );
    } catch (error) {
      // The row is confirmed; the sweep retries the settle while its run is not landed.
      logWarn("[NonceManager] Late bundle landing could not settle its run", {
        tx_hash: mined.hash,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  /** A replaced or dropped public copy's run ends Not landed; a failure leaves it to the reconciler's day limit. */
  private async settleEndedCopy(
    tx: PendingTransaction,
    end: "public-copy-replaced" | "public-copy-dropped"
  ): Promise<void> {
    // The row's newest entry is its run's (livePublicCopy).
    const entry = tx.bundleRuns.at(-1);
    if (!entry) {
      return;
    }
    try {
      // Loaded on use, as in confirmMined.
      const { settleDroppedPublicCopy } = await import(
        "@/lib/web3/bundles/late-landing"
      );
      await settleDroppedPublicCopy(entry.executionId, tx, entry.hashes, end);
    } catch (error) {
      logWarn("[NonceManager] An ended public copy's run could not settle", {
        tx_hash: tx.txHash,
        reason: end,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  /** Update the row at this nonce, only while it is still `fromStatus` (and holds `txHash`) when given. */
  private async updateRow(
    tx: Pick<PendingTransaction, "walletAddress" | "chainId" | "nonce">,
    set: Pick<PendingTransaction, "status">,
    fromStatus?: "dropped" | "pending",
    txHash?: string
  ): Promise<boolean> {
    const updated = await db
      .update(pendingTransactions)
      .set(set)
      .where(
        and(
          eq(pendingTransactions.walletAddress, tx.walletAddress),
          eq(pendingTransactions.chainId, tx.chainId),
          eq(pendingTransactions.nonce, tx.nonce),
          fromStatus ? eq(pendingTransactions.status, fromStatus) : undefined,
          txHash ? eq(pendingTransactions.txHash, txHash) : undefined
        )
      )
      .returning({ nonce: pendingTransactions.nonce });
    return updated.length > 0;
  }

  /**
   * Get the next nonce and increment for subsequent transactions.
   * Call this for each transaction in a multi-tx workflow.
   *
   * A session that can no longer prove it holds the lock gets no more nonces.
   * This is a narrowing, not a fence: it closes the window from the moment the
   * loss is observed to the next allocation, which is the whole window for the
   * second and later transactions of a session. It does NOT cover a loss
   * observed after a nonce was already handed out and before that nonce is
   * broadcast - the gas reads and the broadcast in between can take minutes on
   * a degraded endpoint. Closing that window needs the pending_transactions row
   * to be reserved, fenced on locked_by, BEFORE the broadcast rather than
   * recorded after it, which is a change at every broadcast site.
   */
  getNextNonce(session: NonceSession): number {
    if (session.lost) {
      throw new NonceLockLostError(session);
    }
    const nonce = session.currentNonce;
    session.currentNonce += 1;
    return nonce;
  }

  /**
   * Record a submitted transaction.
   * Call after successfully sending a transaction.
   */
  async recordTransaction(
    session: NonceSession,
    nonce: number,
    txHash: string,
    workflowId?: string,
    gasPrice?: string
  ): Promise<void> {
    await this.upsertPending(session, nonce, {
      txHash,
      workflowId,
      gasPrice,
      bundle: null,
    });

    console.log(
      `[NonceManager] Recorded tx: nonce=${nonce}, hash=${txHash}, ` +
        `execution=${session.executionId}`
    );
  }

  /**
   * Mark a transaction as confirmed.
   * Call after tx.wait() succeeds.
   */
  async confirmTransaction(txHash: string): Promise<void> {
    await db
      .update(pendingTransactions)
      .set({ status: "confirmed", confirmedAt: new Date() })
      .where(eq(pendingTransactions.txHash, txHash));
  }

  /**
   * Record a bundle before the first builder request: every signed hash at
   * this nonce, the last block it targets, and the step that sent it. A crash
   * mid-send still leaves a row that reconcile respects. Returns every hash
   * the same step has signed at this nonce, kept history included.
   */
  async recordBundle(
    session: NonceSession,
    nonce: number,
    bundle: {
      hashes: readonly string[];
      lastTargetBlock: number;
      workflowId?: string;
      gasPrice?: string;
      node?: BundleRun["node"];
      valueReservationId?: string;
      // Runs last in the record's transaction; a throw undoes the record.
      inTransaction?: (tx: Tx) => Promise<void>;
    }
  ): Promise<string[]> {
    const [first] = bundle.hashes;
    if (!first) {
      throw new Error("A bundle needs at least one signed transaction");
    }
    const row = {
      txHash: first,
      workflowId: bundle.workflowId,
      gasPrice: bundle.gasPrice,
      bundle: {
        lastTargetBlock: bundle.lastTargetBlock,
        run: {
          executionId: session.executionId,
          hashes: [...new Set(bundle.hashes)],
          signedAt: Date.now(),
          ...(bundle.node && { node: bundle.node }),
          ...(bundle.valueReservationId && {
            valueReservationId: bundle.valueReservationId,
          }),
        },
      },
    };
    const { valueReservationId, inTransaction } = bundle;
    // The reservation learns the row's key in the same transaction, so the
    // cap never sees one without the other.
    const runs =
      valueReservationId || inTransaction
        ? await db.transaction(async (tx) => {
            const linked =
              !valueReservationId ||
              (await linkBundleReservation(
                valueReservationId,
                {
                  chainId: session.chainId,
                  walletAddress: session.walletAddress,
                  nonce,
                },
                tx
              ));
            if (!linked) {
              throw new Error(
                "The step's value reservation is recorded at another nonce"
              );
            }
            const recorded = await this.upsertPending(session, nonce, row, tx);
            await inTransaction?.(tx);
            return recorded;
          })
        : await this.upsertPending(session, nonce, row);
    const sending = bundleEntryStep({
      executionId: session.executionId,
      node: bundle.node,
    });
    // Same run, node, iteration and loop-back pass; an entry with no node matches only one with none.
    const sameStep = runs.filter((run) => {
      const recorded = bundleEntryStep(run);
      if (!(recorded && sending)) {
        return run.executionId === session.executionId && !run.node && !sending;
      }
      return sameBundleStep(recorded, sending);
    });
    return [...new Set(sameStep.flatMap((run) => run.hashes))];
  }

  /** Confirm a nonce by key, with the hash that was mined. */
  async confirmNonce(
    session: NonceSession,
    nonce: number,
    minedHash: string
  ): Promise<void> {
    await db
      .update(pendingTransactions)
      .set({ status: "confirmed", confirmedAt: new Date(), txHash: minedHash })
      .where(this.ownRow(session, nonce));
  }

  /**
   * Mark a nonce nothing was mined at as dropped, so the next session reuses
   * it. `missed` marks the row's newest bundle entry as a decided miss.
   */
  async markNonceDropped(
    session: NonceSession,
    nonce: number,
    missed?: BundleMiss
  ): Promise<void> {
    const runs = pendingTransactions.bundleRuns;
    await db
      .update(pendingTransactions)
      .set({
        status: "dropped",
        ...(missed && {
          bundleRuns: sql`CASE WHEN jsonb_array_length(${runs}) > 0
            THEN jsonb_set(${runs}, ARRAY[(jsonb_array_length(${runs}) - 1)::text], (${runs} -> -1) || ${JSON.stringify({ missed })}::jsonb)
            ELSE ${runs} END`,
        }),
      })
      .where(
        and(
          this.ownRow(session, nonce),
          eq(pendingTransactions.status, "pending")
        )
      );
  }

  /**
   * Record a public copy on this session's pending row before it is sent (the row's hash becomes the copy's).
   * False when the row is no longer this session's (nothing is sent).
   */
  async markPublicCopy(
    session: NonceSession,
    nonce: number,
    copy: Pick<BundlePublicCopy, "hash" | "kind" | "via" | "block" | "maxFee">
  ): Promise<boolean> {
    const runs = pendingTransactions.bundleRuns;
    const entry: BundlePublicCopy = { ...copy, at: Date.now() };
    const updated = await db
      .update(pendingTransactions)
      .set({
        txHash: copy.hash,
        bundleRuns: sql`jsonb_set(${runs}, ARRAY[(jsonb_array_length(${runs}) - 1)::text], (${runs} -> -1) || ${JSON.stringify({ public: entry })}::jsonb)`,
      })
      .where(
        and(
          this.ownRow(session, nonce),
          eq(pendingTransactions.status, "pending"),
          sql`jsonb_array_length(${runs}) > 0`,
          sql`${runs} -> -1 ->> 'executionId' = ${session.executionId}`
        )
      )
      .returning({ nonce: pendingTransactions.nonce });
    return updated.length > 0;
  }

  /** The public copy never went out (no RPC reached, nonce used): the row is a plain bundle row again. */
  async markPublicCopyRefused(
    session: NonceSession,
    nonce: number
  ): Promise<void> {
    const runs = pendingTransactions.bundleRuns;
    await db
      .update(pendingTransactions)
      .set({
        bundleRuns: sql`jsonb_set(${runs}, ARRAY[(jsonb_array_length(${runs}) - 1)::text, 'public', 'accepted'], 'false'::jsonb)`,
      })
      .where(
        and(
          this.ownRow(session, nonce),
          eq(pendingTransactions.status, "pending"),
          sql`${runs} -> -1 ->> 'executionId' = ${session.executionId}`,
          sql`${runs} -> -1 ? 'public'`
        )
      );
  }

  /** The public copy's send got a clear yes: a copy sent through the user's RPC then never expires unseen. */
  async markPublicCopyAccepted(
    session: NonceSession,
    nonce: number
  ): Promise<void> {
    const runs = pendingTransactions.bundleRuns;
    await db
      .update(pendingTransactions)
      .set({
        bundleRuns: sql`jsonb_set(${runs}, ARRAY[(jsonb_array_length(${runs}) - 1)::text, 'public', 'accepted'], 'true'::jsonb)`,
      })
      .where(
        and(
          this.ownRow(session, nonce),
          eq(pendingTransactions.status, "pending"),
          sql`${runs} -> -1 ->> 'executionId' = ${session.executionId}`,
          sql`${runs} -> -1 ? 'public'`,
          sql`coalesce(${runs} -> -1 -> 'public' ->> 'accepted', '') <> 'false'`
        )
      );
  }

  /** The hash of a live public copy pending at this wallet's nonce, if any. */
  async pendingPublicCopyHash(
    walletAddress: string,
    chainId: number,
    nonce: number
  ): Promise<string | undefined> {
    const [row] = await db
      .select({ txHash: pendingTransactions.txHash })
      .from(pendingTransactions)
      .where(
        and(
          eq(pendingTransactions.walletAddress, walletAddress.toLowerCase()),
          eq(pendingTransactions.chainId, chainId),
          eq(pendingTransactions.nonce, nonce),
          eq(pendingTransactions.status, "pending"),
          livePublicCopySql()
        )
      );
    return row?.txHash;
  }

  private ownRow(session: NonceSession, nonce: number): SQL | undefined {
    return and(
      eq(pendingTransactions.walletAddress, session.walletAddress),
      eq(pendingTransactions.chainId, session.chainId),
      eq(pendingTransactions.nonce, nonce),
      eq(pendingTransactions.executionId, session.executionId)
    );
  }

  /**
   * Upsert on the key, in one statement. A reused nonce replaces the old row,
   * except that the bundle history of a dropped row, or of the same run's
   * pending row, is kept (pruned by age, capped): its signed transactions can
   * be mined until something else is at this nonce.
   */
  private async upsertPending(
    session: NonceSession,
    nonce: number,
    row: {
      txHash: string;
      workflowId?: string;
      gasPrice?: string;
      bundle: { lastTargetBlock: number; run: BundleRun } | null;
    },
    executor: Pick<typeof db, "insert"> = db
  ): Promise<BundleRun[]> {
    const fields = {
      txHash: row.txHash,
      workflowId: row.workflowId,
      gasPrice: row.gasPrice,
      lastTargetBlock: row.bundle?.lastTargetBlock ?? null,
      executionId: session.executionId,
    };
    const cutoff = Date.now() - LATE_BUNDLE_CHECK_MS;
    const upsert = executor
      .insert(pendingTransactions)
      .values({
        walletAddress: session.walletAddress,
        chainId: session.chainId,
        nonce,
        ...fields,
        bundleRuns: row.bundle ? [row.bundle.run] : [],
        status: "pending",
      })
      .onConflictDoUpdate({
        target: [
          pendingTransactions.walletAddress,
          pendingTransactions.chainId,
          pendingTransactions.nonce,
        ],
        set: {
          ...fields,
          bundleRuns: sql`CASE WHEN pending_transactions.status = 'dropped'
            OR (pending_transactions.status = 'pending'
              AND pending_transactions.execution_id = excluded.execution_id) THEN (
            SELECT coalesce(jsonb_agg(kept.run ORDER BY kept.ord), '[]'::jsonb)
            FROM (
              SELECT entry.run, entry.ord
              FROM jsonb_array_elements(pending_transactions.bundle_runs || excluded.bundle_runs)
                WITH ORDINALITY AS entry(run, ord)
              WHERE (entry.run->>'signedAt')::numeric > ${cutoff}
              ORDER BY entry.ord DESC
              LIMIT ${MAX_BUNDLE_RUNS}
            ) kept
          ) ELSE excluded.bundle_runs END`,
          status: "pending",
          submittedAt: new Date(),
          confirmedAt: sql`null`,
        },
      });
    if (!row.bundle) {
      await upsert;
      return [];
    }
    // Only a bundle reads its row back: the history its step signed at this nonce.
    const [written] = await upsert.returning({
      bundleRuns: pendingTransactions.bundleRuns,
    });
    return written?.bundleRuns ?? [];
  }

  /**
   * End the session and release the lock.
   * Call when workflow execution completes (success or failure).
   */
  async endSession(session: NonceSession): Promise<void> {
    // Stop before releasing: a beat landing after the release would find no
    // row on its fence and report a lock loss that never happened.
    this.stopHeartbeat(session);
    await this.releaseLock(
      session.walletAddress,
      session.chainId,
      session.executionId
    );

    console.log(
      `[NonceManager] Session ended for ${session.walletAddress}:${session.chainId}, ` +
        `execution=${session.executionId}`
    );
  }

  /**
   * Extend expires_at every lockTtlMs / HEARTBEATS_PER_TTL while the lock is
   * held. Fenced on locked_by = executionId like releaseLock, so a beat can
   * never revive a lock another execution has taken over; finding no row to
   * extend is how the holder learns it lost the lock.
   */
  private startHeartbeat(lease: LockLease): void {
    const deadline = Date.now() + this.lockTtlMs * MAX_SESSION_TTLS;
    let beatInFlight = false;
    const timer = setInterval(() => {
      if (Date.now() >= deadline) {
        this.giveUpHeartbeat(lease);
        return;
      }
      // Never start a beat while one is still out. On a saturated pool the
      // beats would otherwise queue up as waiters on the pool that is already
      // the bottleneck.
      if (beatInFlight) {
        return;
      }
      beatInFlight = true;
      // Nobody to throw to from a timer: extendLock reports through the
      // logger and the lease's `lost` flag instead.
      this.extendLock(lease)
        .catch(() => undefined)
        .finally(() => {
          beatInFlight = false;
        });
    }, this.lockTtlMs / HEARTBEATS_PER_TTL);
    // A pending beat must never keep the process alive: a process on its way
    // out is exactly the holder the TTL exists to clear.
    timer.unref();
    this.heartbeats.set(lease, timer);
  }

  private stopHeartbeat(lease: LockLease): void {
    const timer = this.heartbeats.get(lease);
    if (timer) {
      clearInterval(timer);
      this.heartbeats.delete(lease);
    }
  }

  /**
   * Stop beating for a session that has outlived MAX_SESSION_TTLS. The lock is
   * still held for up to one more TTL - long enough for an in-flight broadcast
   * to be recorded - but the session gets no further nonces, because within
   * that TTL the row becomes takeable and we would have no way to know.
   */
  private giveUpHeartbeat(lease: LockLease): void {
    this.stopHeartbeat(lease);
    lease.lost = true;
    logSystemWarn(
      ErrorCategory.INFRASTRUCTURE,
      `[NonceManager] Session lifetime exceeded for ${lease.walletAddress}:${lease.chainId}`,
      new Error(
        `[NonceManager] Session lifetime exceeded for ${lease.walletAddress}:${lease.chainId}, ` +
          `holder=${lease.executionId}: heartbeat stopped after ${MAX_SESSION_TTLS} TTLs, ` +
          "the lock will lapse within one more"
      ),
      {
        wallet_address: lease.walletAddress,
        chain_id: String(lease.chainId),
        execution_id: lease.executionId,
      }
    );
  }

  private async extendLock(lease: LockLease): Promise<void> {
    const { walletAddress, chainId, executionId } = lease;
    let extended: { walletAddress: string }[];
    try {
      extended = await db
        .update(walletLocks)
        // NOW(), not a JS Date: the JS value would be fixed when the statement
        // is built, so a beat that waits 200s on a saturated pool would write
        // an expiry only lockTtlMs - 200s away. Postgres evaluates NOW() when
        // the statement actually lands.
        .set({
          expiresAt: sql`NOW() + ${this.lockTtlMs} * interval '1 millisecond'`,
        })
        .where(
          and(
            eq(walletLocks.walletAddress, walletAddress),
            eq(walletLocks.chainId, chainId),
            eq(walletLocks.lockedBy, executionId)
          )
        )
        .returning({ walletAddress: walletLocks.walletAddress });
    } catch (error) {
      // A beat that errors is not a lost lock: the fence may well still hold,
      // and the next beat retries with three quarters of the TTL in hand.
      logWarn("[NonceManager] Lock heartbeat failed", {
        wallet_address: walletAddress,
        chain_id: String(chainId),
        execution_id: executionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    // Extended, or the session ended while this beat was in flight and the
    // release cleared the row first: nothing to report either way.
    if (extended.length > 0 || !this.heartbeats.has(lease)) {
      return;
    }

    this.stopHeartbeat(lease);
    lease.lost = true;
    logSystemWarn(
      ErrorCategory.INFRASTRUCTURE,
      `[NonceManager] Lock lost for ${walletAddress}:${chainId}`,
      new Error(
        `[NonceManager] Lock lost for ${walletAddress}:${chainId}, ` +
          `holder=${executionId}: heartbeat found the lock held by another execution`
      ),
      {
        wallet_address: walletAddress,
        chain_id: String(chainId),
        execution_id: executionId,
      }
    );
  }

  /**
   * Acquire the wallet+chain lock. Each attempt runs two atomic statements:
   *   1. INSERT ... ON CONFLICT DO NOTHING — wins if no row exists for this
   *      wallet+chain yet.
   *   2. UPDATE ... WHERE locked_by IS NULL OR expires_at < NOW(), and no
   *      earlier waiter queued — takes over an unheld or expired lock.
   * Behind a normal holder it retries every lockRetryDelayMs; behind a bundle it queues (WalletBusyError
   * when full) and polls slowly. Waits run in wall-clock time.
   */
  private async acquireLock(
    walletAddress: string,
    chainId: number,
    executionId: string,
    waitUntil?: number
  ): Promise<void> {
    const startedAt = Date.now();
    let waitEnd = startedAt + this.maxLockRetries * this.lockRetryDelayMs;
    const holdWait: HoldWait = { extended: false, preparing: false };
    let waiter: Waiter | undefined;
    let holder: (LockHolder & { checkedAt: number }) | undefined;
    let attempt = 0;
    try {
      for (;;) {
        attempt += 1;
        const take = await this.tryTakeLock(
          walletAddress,
          chainId,
          executionId,
          attempt,
          waiter
        );
        if (take === "taken") {
          return;
        }
        if (waitUntil !== undefined && Date.now() >= waitUntil) {
          throw new NonceLockWaitEndedError(
            `The wallet ${walletAddress}:${chainId} was still in use at the wait limit`
          );
        }
        holder = await this.holderOf(walletAddress, chainId, take, holder);
        // A row that lapsed and was cleared is gone: it joins again, at the back.
        if (waiter && !(await renewWaiter(waiter))) {
          waiter = undefined;
        }
        // Only a bundle holder makes runs queue: behind a normal one they retry as before.
        if (!waiter && holder?.bundle) {
          waiter = await this.joinQueue(walletAddress, chainId, executionId);
        }
        if (Date.now() >= waitEnd) {
          const extended = await this.holdWaitEnd(
            walletAddress,
            chainId,
            holdWait,
            holder,
            waiter !== undefined
          );
          if (extended === undefined || extended <= Date.now()) {
            break;
          }
          waitEnd = extended;
        }
        await sleep(
          Math.max(
            0,
            Math.min(
              lockPauseMs(this.lockRetryDelayMs, holder),
              waitEnd - Date.now(),
              (waitUntil ?? Number.POSITIVE_INFINITY) - Date.now()
            )
          )
        );
      }
    } finally {
      if (waiter) {
        await leaveWaitQueue(waiter);
      }
    }

    // Exhausting the budget means the wallet is oversubscribed, not that the
    // engine faulted: writes from one wallet are serialized by design, and the
    // lock is the only thing that measures the overload. Reported as a user
    // error so it carries an actionable message and counts a metric without
    // paging, and phrased so the author knows which lever to pull.
    const waitSeconds = Math.round((Date.now() - startedAt) / 1000);
    const failure = new Error(
      `Wallet is saturated: could not acquire the nonce lock for ${walletAddress}:${chainId} after ${waitSeconds}s. Transactions from one wallet are sent one at a time (a bundle step holds its wallet until its outcome is decided), so reduce this workflow's trigger rate or spread writes across additional wallets.`
    );
    logUserError(
      ErrorCategory.CONFIGURATION,
      "[NonceManager] acquire_failed",
      failure,
      {
        wallet_address: walletAddress,
        chain_id: String(chainId),
        execution_id: executionId,
        attempts: String(attempt),
      }
    );
    throw failure;
  }

  /**
   * One take: the first lock row, or an unheld or expired one when no earlier waiter is queued.
   * Lost, it returns the holder it read (undefined when the lock was not live).
   */
  private async tryTakeLock(
    walletAddress: string,
    chainId: number,
    executionId: string,
    attempt: number,
    waiter: Waiter | undefined
  ): Promise<"taken" | LiveLock | undefined> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.lockTtlMs);

    const inserted = await db
      .insert(walletLocks)
      .values({
        walletAddress,
        chainId,
        lockedBy: executionId,
        lockedAt: now,
        expiresAt,
      })
      .onConflictDoNothing()
      .returning({ walletAddress: walletLocks.walletAddress });

    if (inserted.length > 0) {
      console.log(
        `[NonceManager] Lock acquired for ${walletAddress}:${chainId}, ` +
          `execution=${executionId}, expires=${expiresAt.toISOString()}`
      );
      return "taken";
    }

    // Read the prior holder before the takeover so observability can
    // distinguish "took over from a wedged execution" from "took over a
    // never-held row." We only log this if the takeover actually wins.
    const priorHolderRow = await db
      .select({
        lockedBy: walletLocks.lockedBy,
        lockedAt: walletLocks.lockedAt,
        expiresAt: walletLocks.expiresAt,
      })
      .from(walletLocks)
      .where(
        and(
          eq(walletLocks.walletAddress, walletAddress),
          eq(walletLocks.chainId, chainId)
        )
      )
      .limit(1);

    const taken = await db
      .update(walletLocks)
      .set({
        lockedBy: executionId,
        lockedAt: now,
        expiresAt,
      })
      .where(
        and(
          eq(walletLocks.walletAddress, walletAddress),
          eq(walletLocks.chainId, chainId),
          or(
            isNull(walletLocks.lockedBy),
            lt(walletLocks.expiresAt, sql`NOW()`)
          ),
          firstInLine(walletAddress, chainId, waiter)
        )
      )
      .returning({ walletAddress: walletLocks.walletAddress });

    if (taken.length === 0) {
      const prior = priorHolderRow[0];
      return prior?.lockedBy &&
        prior.lockedAt &&
        prior.expiresAt &&
        prior.expiresAt.getTime() > Date.now()
        ? { lockedBy: prior.lockedBy, lockedAt: prior.lockedAt.getTime() }
        : undefined;
    }
    const priorHolder = priorHolderRow[0]?.lockedBy ?? null;
    const priorExpires = priorHolderRow[0]?.expiresAt;
    if (priorHolder !== null) {
      // Takeover from an expired holder is the operational smoke signal
      // for KEEP-344-class incidents — log it loudly so we can correlate
      // with whichever execution leaked the lock.
      const expiredAgoMs = priorExpires
        ? Date.now() - priorExpires.getTime()
        : null;
      logSystemWarn(
        ErrorCategory.INFRASTRUCTURE,
        `[NonceManager] Lock takeover for ${walletAddress}:${chainId}`,
        new Error(
          `[NonceManager] Lock takeover for ${walletAddress}:${chainId}, ` +
            `priorHolder=${priorHolder}, expiredAgoMs=${expiredAgoMs}, ` +
            `newHolder=${executionId}`
        ),
        {
          wallet_address: walletAddress,
          chain_id: String(chainId),
          prior_holder: priorHolder,
          expired_ago_ms:
            expiredAgoMs === null ? "unknown" : String(expiredAgoMs),
          execution_id: executionId,
        }
      );
    }
    console.log(
      `[NonceManager] Lock acquired for ${walletAddress}:${chainId}, ` +
        `execution=${executionId}, expires=${expiresAt.toISOString()}, ` +
        `attempt=${attempt}`
    );
    return "taken";
  }

  /**
   * A place in the wallet's queue, or WalletBusyError (nothing sent) when it is full or another run of this
   * workflow already waits there.
   */
  private async joinQueue(
    walletAddress: string,
    chainId: number,
    executionId: string
  ): Promise<Waiter> {
    const maxWaiters = walletLockMaxWaiters();
    const joined = await joinWaitQueue(
      walletAddress,
      chainId,
      executionId,
      maxWaiters
    );
    if (typeof joined !== "string") {
      return joined;
    }
    const busy = new WalletBusyError(
      walletAddress,
      chainId,
      maxWaiters,
      joined
    );
    logUserError(
      ErrorCategory.CONFIGURATION,
      "[NonceManager] queue_full",
      busy,
      {
        wallet_address: walletAddress,
        chain_id: String(chainId),
        execution_id: executionId,
        max_waiters: String(maxWaiters),
        reason: joined,
      }
    );
    throw busy;
  }
  /**
   * Where a waiter whose budget ran out keeps waiting to, read from the live
   * holder: behind a bundle (a pending bundle row recorded under its lock),
   * to its longest hold's end; on a wallet that sends bundles here, behind a
   * holder still inside the pre-record budget with no row yet (a bundle may
   * be preparing), to that budget's end, then it checks again, whoever holds
   * the lock then. At most one of each, so the wait stays bounded. A queued
   * waiter instead waits out each new holder (a bundle to its longest hold, any
   * other for the normal budget from its take): the queue limit bounds how many.
   */
  private async holdWaitEnd(
    walletAddress: string,
    chainId: number,
    wait: HoldWait,
    holder: LockHolder | undefined,
    queued: boolean
  ): Promise<number | undefined> {
    if (!holder) {
      return;
    }
    if (queued) {
      const key = `${holder.lockedBy}:${holder.lockedAt}:${holder.bundle}`;
      if (wait.queuedFor === key) {
        return;
      }
      wait.queuedFor = key;
      wait.extended = true;
      return holder.bundle
        ? holder.lockedAt + LONGEST_BUNDLE_HOLD_MS + BUNDLE_WAIT_MARGIN_MS
        : holder.lockedAt + this.maxLockRetries * this.lockRetryDelayMs;
    }
    if (wait.extended) {
      return;
    }
    // Holder pod and waiter clocks differ by less than the margin.
    if (holder.bundle) {
      wait.extended = true;
      return holder.lockedAt + LONGEST_BUNDLE_HOLD_MS + BUNDLE_WAIT_MARGIN_MS;
    }
    const prepared =
      holder.lockedAt + BUNDLE_PRE_RECORD_MS + BUNDLE_WAIT_MARGIN_MS;
    if (
      wait.preparing ||
      prepared <= Date.now() ||
      !(await this.sendsBundles(walletAddress, chainId))
    ) {
      return;
    }
    wait.preparing = true;
    return prepared;
  }

  /** Whether this wallet sent a bundle on this chain within the late-landing window. */
  private async sendsBundles(
    walletAddress: string,
    chainId: number
  ): Promise<boolean> {
    try {
      const [row] = await db
        .select({ submittedAt: pendingTransactions.submittedAt })
        .from(pendingTransactions)
        .where(
          and(
            eq(pendingTransactions.walletAddress, walletAddress),
            eq(pendingTransactions.chainId, chainId),
            ne(pendingTransactions.bundleRuns, sql`'[]'::jsonb`),
            gt(
              pendingTransactions.submittedAt,
              new Date(Date.now() - LATE_BUNDLE_CHECK_MS)
            )
          )
        )
        .limit(1);
      return row !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * The live holder and whether it recorded a pending bundle row here under this lock; the last answer
   * stands for the same holder once it had a row, or for HOLDER_BUNDLE_CHECK_MS. Unreadable counts as no row.
   */
  private async holderOf(
    walletAddress: string,
    chainId: number,
    live: LiveLock | undefined,
    last: (LockHolder & { checkedAt: number }) | undefined
  ): Promise<(LockHolder & { checkedAt: number }) | undefined> {
    if (!live) {
      return;
    }
    if (
      last?.lockedBy === live.lockedBy &&
      last.lockedAt === live.lockedAt &&
      (last.bundle || Date.now() - last.checkedAt < HOLDER_BUNDLE_CHECK_MS)
    ) {
      return last;
    }
    let bundle = false;
    try {
      // Since the lock (less clock skew): an earlier step's stale row of the same run does not count.
      const since = Math.max(
        live.lockedAt - BUNDLE_WAIT_MARGIN_MS,
        Date.now() - MAX_BUNDLE_WINDOW_MS
      );
      const [row] = await db
        .select({ nonce: pendingTransactions.nonce })
        .from(pendingTransactions)
        .where(
          and(
            eq(pendingTransactions.walletAddress, walletAddress),
            eq(pendingTransactions.chainId, chainId),
            eq(pendingTransactions.status, "pending"),
            eq(pendingTransactions.executionId, live.lockedBy),
            isNotNull(pendingTransactions.lastTargetBlock),
            gt(pendingTransactions.submittedAt, new Date(since))
          )
        )
        .limit(1);
      bundle = row !== undefined;
    } catch {
      // Unreadable: the plain wait stands.
    }
    return { ...live, bundle, checkedAt: Date.now() };
  }

  /**
   * Release the lock if (and only if) we still hold it. No-op if another
   * holder has already taken over an expired lock from us.
   */
  private async releaseLock(
    walletAddress: string,
    chainId: number,
    executionId: string
  ): Promise<void> {
    await db
      .update(walletLocks)
      .set({
        lockedBy: null,
        lockedAt: null,
        expiresAt: sql`NOW()`,
      })
      .where(
        and(
          eq(walletLocks.walletAddress, walletAddress),
          eq(walletLocks.chainId, chainId),
          eq(walletLocks.lockedBy, executionId)
        )
      );

    console.log(
      `[NonceManager] Lock released for ${walletAddress}:${chainId}, ` +
        `execution=${executionId}`
    );
  }
}

// Singleton instance
let instance: NonceManager | null = null;

export function getNonceManager(options?: NonceManagerOptions): NonceManager {
  if (!instance) {
    instance = new NonceManager(options);
  }
  return instance;
}

// Reset singleton (for testing)
export function resetNonceManager(): void {
  instance = null;
}
