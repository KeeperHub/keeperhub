/**
 * Closes the reserves in bundle_step_runs. A signed bundle stays valid until
 * its nonce is used, so a reserve ends only when one of its hashes is mined, or
 * on proof that another transaction used the nonce; never by time.
 */
import "server-only";

import { and, asc, eq, isNull, lt, sql } from "drizzle-orm";
import type { ethers } from "ethers";
import { db } from "@/lib/db";
import {
  type BundleStepRun,
  bundleStepRuns,
  pendingTransactions,
} from "@/lib/db/schema-extensions";
import { logWarn } from "@/lib/logging";
import { PlatformRpcPurpose, platformScope, rpc } from "@/lib/rpc/engine";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import { HOUR_MS, MINUTE_MS } from "@/lib/utils/duration";
import {
  laggedMinedCount,
  NONCE_LAG_BLOCKS,
  NONCE_SEARCH_WINDOW_BLOCKS,
} from "@/lib/web3/nonce-use";
import {
  findMinedHash,
  LATE_BUNDLE_CHECK_MS,
  MAX_BUNDLE_WINDOW_MS,
  type MinedHash,
  type NonceKey,
} from "./bundle-history";
import { isBundleAutoFeeActive } from "./rollout";
import { boundStatements } from "./run-record";

// Nonces one sweep looks at; the ones checked longest ago go first.
const SWEEP_NONCES = 100;
// A nonce open for more than a day is read once an hour.
const OLD_NONCE_EVERY_MS = HOUR_MS;
// A run this old without an ending was cut off: its step ended long ago.
const CUT_OFF_MS = 15 * MINUTE_MS;

type Reader = <T>(
  read: (provider: ethers.Provider) => Promise<T>
) => Promise<T>;

/** KeeperHub's endpoints: an organization's own RPC never decides what a run cost. */
async function platformReader(chainId: number): Promise<Reader> {
  const client = await rpc.evm(
    platformScope(PlatformRpcPurpose.SEND_CHECK),
    chainId
  );
  const manager: RpcProviderManager = client.manager;
  return (read) => manager.executeWithFailover(read, "read");
}

/** What used the nonce: one of our hashes with its real cost, or another transaction (hash null when not read). */
type NonceUse =
  | {
      kind: "ours";
      mined: MinedHash & { blockNumber: number; feeWei: bigint };
      minedAt: Date;
      baseFeeWei: bigint | null;
    }
  | { kind: "other"; hash: string | null };

const atNonce = (key: NonceKey) =>
  and(
    eq(bundleStepRuns.walletAddress, key.walletAddress.toLowerCase()),
    eq(bundleStepRuns.chainId, key.chainId),
    eq(bundleStepRuns.nonce, key.nonce)
  );

const isOpen = eq(bundleStepRuns.reserveOpen, true);

type PendingRow = Pick<
  typeof pendingTransactions.$inferSelect,
  "status" | "txHash" | "bundleRuns"
>;

async function pendingRowAt(key: NonceKey): Promise<PendingRow | undefined> {
  const [row] = await db
    .select({
      status: pendingTransactions.status,
      txHash: pendingTransactions.txHash,
      bundleRuns: pendingTransactions.bundleRuns,
    })
    .from(pendingTransactions)
    .where(
      and(
        eq(pendingTransactions.walletAddress, key.walletAddress.toLowerCase()),
        eq(pendingTransactions.chainId, key.chainId),
        eq(pendingTransactions.nonce, key.nonce)
      )
    );
  return row;
}

/** Our mined hash with its block; undefined while a part of it cannot be read. */
async function oursAt(
  read: Reader,
  mined: MinedHash
): Promise<NonceUse | undefined> {
  const { blockNumber, feeWei } = mined;
  if (blockNumber === null || feeWei === null) {
    return;
  }
  const block = await read((provider) => provider.getBlock(blockNumber));
  return block
    ? {
        kind: "ours",
        mined: { ...mined, blockNumber, feeWei },
        minedAt: new Date(block.timestamp * 1000),
        baseFeeWei: block.baseFeePerGas ?? null,
      }
    : undefined;
}

/**
 * Proof that another transaction used the nonce: the hash the wallet's record
 * was confirmed with, read back as mined from this wallet at this nonce; else
 * the block in which the mined count passed the nonce, which holds none of ours.
 */
async function otherUse(
  read: Reader,
  key: NonceKey,
  confirmedHash: string | undefined,
  range: { from: number; to: number },
  ours: ReadonlySet<string>,
  deadline: number
): Promise<NonceUse | undefined> {
  const wallet = key.walletAddress.toLowerCase();
  if (confirmedHash && !ours.has(confirmedHash.toLowerCase())) {
    const tx = await read((provider) => provider.getTransaction(confirmedHash));
    if (
      tx?.blockNumber != null &&
      tx.from.toLowerCase() === wallet &&
      tx.nonce === key.nonce
    ) {
      return { kind: "other", hash: confirmedHash.toLowerCase() };
    }
  }
  const countAt = (block: number): Promise<number> =>
    read((provider) => provider.getTransactionCount(wallet, block));
  // count(low) <= nonce < count(high): halve down to the block that used it.
  let low = Math.max(0, range.from);
  let high = range.to;
  if (high <= low || (await countAt(low)) > key.nonce) {
    return;
  }
  if ((await countAt(high)) <= key.nonce) {
    return;
  }
  while (high - low > 1) {
    if (Date.now() >= deadline) {
      return;
    }
    const middle = Math.floor((low + high) / 2);
    if ((await countAt(middle)) > key.nonce) {
      high = middle;
    } else {
      low = middle;
    }
  }
  const block = await read((provider) => provider.getBlock(high, true));
  if (!block) {
    return;
  }
  const used = block.prefetchedTransactions.find(
    (tx) => tx.from.toLowerCase() === wallet && tx.nonce === key.nonce
  );
  const hash = used?.hash.toLowerCase();
  // Ours after all: its receipt is not readable yet.
  if (block.transactions.some((each) => ours.has(each.toLowerCase()))) {
    return;
  }
  return { kind: "other", hash: hash ?? null };
}

/** The landed run's row: cost and day, and its result if the step could not decide it. */
function landedColumns(
  row: BundleStepRun,
  use: Extract<NonceUse, { kind: "ours" }>,
  publicHash: string | null,
  // The step itself saw this landing.
  live: boolean
) {
  const { mined } = use;
  const undecided = row.result === null || row.reason === "public-pending";
  const inTargets =
    row.lastTargetBlock !== null && mined.blockNumber <= row.lastTargetBlock;
  const late = undecided
    ? !(publicHash || inTargets)
    : !live && row.result !== "won";
  let decided: Pick<BundleStepRun, "result" | "reason"> | undefined;
  if (undecided && publicHash) {
    decided = {
      result: "not-counted",
      reason: mined.succeeded ? "public-won" : "public-lost",
    };
  } else if (undecided) {
    decided =
      mined.succeeded && inTargets
        ? { result: "won", reason: null }
        : { result: "not-counted", reason: "cannot-tell" };
  }
  const landedHash = mined.hash.toLowerCase();
  const landed = row.blocks.find(
    (block) =>
      block.number === mined.blockNumber &&
      block.hash.toLowerCase() === landedHash
  );
  return {
    reserveOpen: false,
    settledAt: sql`clock_timestamp()`,
    landedHash,
    landedBlock: mined.blockNumber,
    landedOk: mined.succeeded,
    landedLate: late,
    gasUsed: mined.gasUnits?.toString() ?? null,
    baseFeeWei: use.baseFeeWei?.toString() ?? null,
    paidWei: mined.feeWei.toString(),
    paidAt: use.minedAt,
    ...(publicHash && { publicHash }),
    ...(landed && { tipWei: landed.tipWei }),
    ...(landed?.bundleHash && { bundleHash: landed.bundleHash }),
    ...decided,
  };
}

/** The public copy this row's own run sent at the nonce, if one went out. */
function publicHashOf(
  row: BundleStepRun,
  pending: PendingRow | undefined
): string | null {
  if (row.publicHash) {
    return row.publicHash;
  }
  const copies = (pending?.bundleRuns ?? []).flatMap((run) =>
    run.executionId === row.executionId &&
    run.public &&
    run.public.accepted !== false &&
    row.hashes.includes(run.public.hash.toLowerCase())
      ? [run.public.hash.toLowerCase()]
      : []
  );
  return copies.at(-1) ?? null;
}

/**
 * Closes every open row at the nonce. One row gets the cost: the run that saw
 * the landing, else the oldest that signed the mined hash. The others cost nothing.
 */
async function closeNonce(
  key: NonceKey,
  use: NonceUse,
  pending: PendingRow | undefined,
  liveRef: string | undefined
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    const rows = await tx
      .select()
      .from(bundleStepRuns)
      .where(atNonce(key))
      .orderBy(asc(bundleStepRuns.firstAt), asc(bundleStepRuns.id))
      .for("update");
    const usedBy =
      use.kind === "ours" ? use.mined.hash.toLowerCase() : use.hash;
    const holders =
      use.kind === "ours" && !rows.some((row) => row.landedHash === usedBy)
        ? rows.filter(
            (row) => row.reserveOpen && row.hashes.includes(usedBy ?? "")
          )
        : [];
    const owner = holders.find((row) => row.ref === liveRef) ?? holders[0];
    for (const row of rows) {
      if (!row.reserveOpen) {
        continue;
      }
      const columns =
        use.kind === "ours" && row === owner
          ? landedColumns(
              row,
              use,
              publicHashOf(row, pending),
              row.ref === liveRef
            )
          : {
              reserveOpen: false,
              settledAt: sql`clock_timestamp()`,
              nonceUsedBy: usedBy,
              ...((row.result === null || row.reason === "public-pending") && {
                result: "not-counted" as const,
                reason: "cannot-tell" as const,
              }),
            };
      await tx
        .update(bundleStepRuns)
        .set(columns)
        .where(eq(bundleStepRuns.id, row.id));
    }
  });
}

/**
 * Reads what happened at one nonce and closes its open rows, or leaves them
 * open when that cannot be proved. `live`: called by the step that just saw
 * `hash` mined. Reads the chain first and holds no lock while it does.
 */
export async function settleNonce(
  key: NonceKey,
  options: {
    deadline: number;
    live?: { ref: string; hash: string };
    // Shared by a sweep: one count per wallet, and the head it was read at.
    minedCount?: (read: Reader) => Promise<number>;
    read?: Reader;
  }
): Promise<"open" | "closed"> {
  const { deadline, live } = options;
  const rows = await db
    .select({
      hashes: bundleStepRuns.hashes,
      blocks: bundleStepRuns.blocks,
    })
    .from(bundleStepRuns)
    .where(and(atNonce(key), isOpen));
  const hashes = [...new Set(rows.flatMap((row) => row.hashes))];
  if (hashes.length === 0) {
    return "open";
  }
  const read = options.read ?? (await platformReader(key.chainId));
  const readReceipt = (hash: string) =>
    read((provider) => provider.getTransactionReceipt(hash));
  if (!live) {
    const count = options.minedCount
      ? await options.minedCount(read)
      : await read((provider) => laggedMinedCount(provider, key.walletAddress));
    if (count <= key.nonce) {
      return "open";
    }
  }
  const { mined, complete } = await findMinedHash(
    live ? [live.hash.toLowerCase()] : hashes,
    readReceipt,
    deadline
  );
  if (!mined && (live || !complete)) {
    return "open";
  }
  const pending = await pendingRowAt(key);
  let use: NonceUse | undefined;
  if (mined) {
    use = await oursAt(read, mined);
  } else {
    const targets = rows.flatMap((row) =>
      row.blocks.map((each) => each.number)
    );
    const head = await read((provider) => provider.getBlockNumber());
    use = await otherUse(
      read,
      key,
      pending?.status === "confirmed" ? pending.txHash : undefined,
      // Signed with the nonce unused before its first target; the last blocks may still be reorganised.
      {
        from: Math.min(...targets) - NONCE_SEARCH_WINDOW_BLOCKS,
        to: head - NONCE_LAG_BLOCKS,
      },
      new Set(hashes),
      deadline
    );
  }
  if (!use) {
    return "open";
  }
  await closeNonce(key, use, pending, live?.ref);
  return "closed";
}

/** Runs cut off before their end: one never signed gives its reserve back, one that did gets a result. */
async function endCutOffRuns(now: Date): Promise<void> {
  const before = new Date(now.getTime() - CUT_OFF_MS);
  await db
    .update(bundleStepRuns)
    .set({
      ref: null,
      countedRefs: sql`jsonb_build_array(${bundleStepRuns.ref})`,
      result: "not-sent",
      reason: "refused",
      reserveOpen: false,
      nonce: null,
      highestCostWei: null,
    })
    .where(
      and(
        isOpen,
        eq(bundleStepRuns.hashes, sql`'[]'::jsonb`),
        lt(bundleStepRuns.lastAt, before)
      )
    );
  await db
    .update(bundleStepRuns)
    .set({ result: "not-counted", reason: "cannot-tell" })
    .where(
      and(
        isOpen,
        isNull(bundleStepRuns.result),
        lt(bundleStepRuns.lastAt, before)
      )
    );
}

/**
 * The open reserves, at any age and for any step, also one that no longer runs.
 * Oldest check first. Nothing is read while the rollout is off; rows wait.
 */
export async function sweepBundleRuns(
  now: Date,
  deadline: number
): Promise<{ examined: number; closed: number }> {
  const summary = { examined: 0, closed: 0 };
  if (!isBundleAutoFeeActive() || Date.now() >= deadline) {
    return summary;
  }
  const checked = sql`min(coalesce(${bundleStepRuns.checkedAt}, 'epoch'::timestamptz))`;
  const newest = sql`max(${bundleStepRuns.lastAt})`;
  const at = (ms: number) =>
    sql`${new Date(now.getTime() - ms).toISOString()}::timestamptz`;
  const nonces = await db
    .select({
      walletAddress: bundleStepRuns.walletAddress,
      chainId: bundleStepRuns.chainId,
      nonce: bundleStepRuns.nonce,
    })
    .from(bundleStepRuns)
    .where(and(isOpen, sql`${bundleStepRuns.hashes} <> '[]'::jsonb`))
    .groupBy(
      bundleStepRuns.walletAddress,
      bundleStepRuns.chainId,
      bundleStepRuns.nonce
    )
    .having(
      // The step itself watches a young bundle.
      sql`${newest} < ${at(MAX_BUNDLE_WINDOW_MS)} AND (${newest} > ${at(LATE_BUNDLE_CHECK_MS)} OR ${checked} < ${at(OLD_NONCE_EVERY_MS)})`
    )
    .orderBy(asc(checked))
    .limit(SWEEP_NONCES);

  const readers = new Map<number, Promise<Reader>>();
  const counts = new Map<string, Promise<number>>();
  for (const { walletAddress, chainId, nonce } of nonces) {
    if (Date.now() >= deadline) {
      break;
    }
    if (walletAddress === null || chainId === null || nonce === null) {
      continue;
    }
    summary.examined += 1;
    const key = { walletAddress, chainId, nonce };
    try {
      let reader = readers.get(chainId);
      if (!reader) {
        reader = platformReader(chainId);
        readers.set(chainId, reader);
      }
      const wallet = `${chainId}:${walletAddress}`;
      const ended = await settleNonce(key, {
        deadline,
        read: await reader,
        minedCount: (read) => {
          let count = counts.get(wallet);
          if (!count) {
            count = read((provider) =>
              laggedMinedCount(provider, walletAddress)
            );
            counts.set(wallet, count);
          }
          return count;
        },
      });
      summary.closed += ended === "closed" ? 1 : 0;
    } catch (error) {
      logWarn("[Bundle] A run's nonce could not be read; its reserve stays", {
        chain_id: String(chainId),
        error: error instanceof Error ? error.name : "unknown",
      });
    }
    await db
      .update(bundleStepRuns)
      .set({ checkedAt: now })
      .where(and(atNonce(key), isOpen));
  }
  await endCutOffRuns(now);
  return summary;
}
