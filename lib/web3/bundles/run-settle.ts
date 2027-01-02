/**
 * Closes the reserves in bundle_step_runs. A signed bundle stays valid until its
 * nonce is used, so a reserve ends only on that, a few blocks deep: one of its
 * hashes was mined, or another transaction was; never by time.
 */
import "server-only";

import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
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
  type BundleStepRun,
  bundleStepRuns,
  pendingTransactions,
} from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";
import { bundleStepRef } from "@/lib/execute/value-ledger";
import { logWarn } from "@/lib/logging";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@/lib/utils/duration";
import {
  firstBlockPast,
  laggedMinedCount,
  NONCE_LAG_BLOCKS,
  NONCE_SEARCH_WINDOW_BLOCKS,
  usedAt,
} from "@/lib/web3/nonce-use";
import { bundleEntryStep } from "@/lib/web3/send-mode";
import {
  findMinedHash,
  LATE_BUNDLE_CHECK_MS,
  MAX_BUNDLE_WINDOW_MS,
  type MinedHash,
  type NonceKey,
  provedReplaced,
} from "./bundle-history";
import { isBundleAutoFeeActive } from "./rollout";
import {
  adoptSigned,
  boundStatements,
  hashesOfStep,
  NO_LANDING,
} from "./run-record";
import { sendCheckManager } from "./send-check-rpc";

// Nonces one sweep looks at; the ones checked longest ago go first.
const SWEEP_NONCES = 100;
// A nonce open for more than a day is read once an hour.
const OLD_NONCE_EVERY_MS = HOUR_MS;
// A run this old without an ending was cut off: its step ended long ago.
const CUT_OFF_MS = 15 * MINUTE_MS;

// Receipts read one by one before the block search, which costs about 15 reads whatever the number of hashes.
const FIRST_RECEIPTS = 20;
// The others are read this many at a time.
const RECEIPTS_AT_ONCE = 10;
// A node without an archive keeps the state of its last 128 blocks.
const RECENT_STATE_BLOCKS = 120;

// Unsigned claims one sweep gives back.
const SWEEP_CLAIMS = 100;
// Rows closed in one transaction; a step that misses for weeks leaves thousands at one nonce.
const CLOSE_AT_ONCE = 500;
// Longer than for a step's own writes: these rows are old and nothing waits for them.
const CLOSE_STATEMENT_MS = 10_000;

/** One of the sweep's writes: a locked row stops it after a second, not after the connection's limit. */
async function sweepWrite<T>(write: (tx: Tx) => Promise<T>): Promise<T> {
  return await db.transaction(async (tx) => {
    await boundStatements(tx, undefined, CLOSE_STATEMENT_MS);
    return await write(tx);
  });
}

type Answer<T> = { value: T; endpoint: ethers.Provider | undefined };
type Reader = <T>(
  read: (provider: ethers.Provider) => Promise<T>
) => Promise<Answer<T>>;

/** The database's own code when there is one (57014: a statement took too long), else the error's name. */
function errorCode(error: unknown): string {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  if (cause instanceof Error) {
    return "code" in cause ? String(cause.code) : cause.name;
  }
  return "unknown";
}

/** KeeperHub's endpoints: an organization's own RPC never decides what a run cost. */
async function platformReader(chainId: number): Promise<Reader> {
  const manager = await sendCheckManager(chainId);
  return async (read) => {
    let endpoint: ethers.Provider | undefined;
    const value = await manager.executeWithFailover((provider) => {
      // The provider of the attempt that resolves is the one that answered.
      endpoint = provider;
      return read(provider);
    }, "read");
    return { value, endpoint };
  };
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
const isSigned = sql`${bundleStepRuns.hashes} <> '[]'::jsonb`;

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
  const { value: block } = await read((provider) =>
    provider.getBlock(blockNumber)
  );
  return block
    ? {
        kind: "ours",
        mined: { ...mined, blockNumber, feeWei },
        minedAt: new Date(block.timestamp * 1000),
        baseFeeWei: block.baseFeePerGas ?? null,
      }
    : undefined;
}

type OtherUse = Extract<NonceUse, { kind: "other" }>;

/** One of our hashes is in the block that used the nonce; its receipt is still to be read. */
type OursFound = { kind: "ours-found"; hash: string };

/** A mined count at an old block could not be read: the node keeps old state for a while only. */
class OldStateMissing extends Error {}

/**
 * Who used the nonce, found on chain: the hash the wallet's record was confirmed
 * with, read back as mined from this wallet at this nonce; else the block in which
 * the mined count passed the nonce. Undefined when the search cannot tell, also
 * when that block shows neither: a stale node, or a nonce used without a transaction.
 */
async function otherUse(
  read: Reader,
  key: NonceKey,
  confirmedHash: string | undefined,
  range: { from: number; widest: number; to: number },
  ours: ReadonlySet<string>,
  deadline: number
): Promise<OtherUse | OursFound | undefined> {
  const wallet = key.walletAddress.toLowerCase();
  if (confirmedHash && !ours.has(confirmedHash.toLowerCase())) {
    const { value: tx } = await read((provider) =>
      provider.getTransaction(confirmedHash)
    );
    if (
      tx?.blockNumber != null &&
      tx.from.toLowerCase() === wallet &&
      tx.nonce === key.nonce
    ) {
      return { kind: "other", hash: confirmedHash.toLowerCase() };
    }
  }
  let low = Math.max(0, range.from);
  const high = range.to;
  const countAt = async (block: number): Promise<number> => {
    if (Date.now() >= deadline) {
      throw new Error("out of time");
    }
    try {
      const count = await read((provider) =>
        provider.getTransactionCount(wallet, block)
      );
      return count.value;
    } catch (error) {
      // A newer block's state is there: that read only failed, and the next sweep tries again.
      throw block < high - RECENT_STATE_BLOCKS ? new OldStateMissing() : error;
    }
  };
  if (high <= low || (await countAt(high)) <= key.nonce) {
    return;
  }
  // Near the head first: a use found soon needs no old state, however long ago the last run was.
  const near = high - RECENT_STATE_BLOCKS;
  if (near > low && (await countAt(near)) <= key.nonce) {
    low = near;
  } else if ((await countAt(low)) > key.nonce) {
    low = Math.max(0, range.widest);
    if (range.widest >= range.from || (await countAt(low)) > key.nonce) {
      return;
    }
  }
  const first = await firstBlockPast(countAt, key.nonce, { low, high });
  const { value: block } = await read((provider) =>
    provider.getBlock(first, true)
  );
  if (!block) {
    return;
  }
  const found = block.transactions.find((each) => ours.has(each.toLowerCase()));
  if (found) {
    return { kind: "ours-found", hash: found.toLowerCase() };
  }
  const used = usedAt(block, wallet, key.nonce);
  return used ? { kind: "other", hash: used } : undefined;
}

/** The step itself saw its transaction mined. */
const SAW_LANDING = ["included", "reverted"];
const sawLanding = (row: Pick<BundleStepRun, "sendOutcome">): boolean =>
  row.sendOutcome !== null && SAW_LANDING.includes(row.sendOutcome);

/** Not decided by its step: cut off or not checked, its public copy open, or a landing that may still move. */
const undecided = sql<boolean>`(${bundleStepRuns.result} IS NULL
  OR coalesce(${bundleStepRuns.reason}, '') = 'public-pending'
  OR coalesce(${bundleStepRuns.sendOutcome}, '') IN ('included', 'reverted')
  OR (coalesce(${bundleStepRuns.reason}, '') = 'cannot-tell'
    AND coalesce(${bundleStepRuns.sendOutcome}, 'not-checked') = 'not-checked'))`;

const WHOLE_ROW = { ...getTableColumns(bundleStepRuns), undecided };
type WholeRow = BundleStepRun & { undecided: boolean };

// What is read of every open row at a nonce: there can be tens of thousands, so not their blocks.
const LIGHT_ROW = {
  id: bundleStepRuns.id,
  ref: bundleStepRuns.ref,
  hashes: bundleStepRuns.hashes,
  lastAt: bundleStepRuns.lastAt,
  landedHash: bundleStepRuns.landedHash,
  publicHash: bundleStepRuns.publicHash,
  sendOutcome: bundleStepRuns.sendOutcome,
  undecided,
  firstTarget: sql<
    number | null
  >`least(${bundleStepRuns.lastTargetBlock}, (SELECT min((block ->> 'number')::bigint) FROM jsonb_array_elements(${bundleStepRuns.blocks}) AS block))::float8`,
};
type LightRow = Pick<
  BundleStepRun,
  | "id"
  | "ref"
  | "hashes"
  | "lastAt"
  | "landedHash"
  | "publicHash"
  | "sendOutcome"
> & { undecided: boolean; firstTarget: number | null };

// Not Math.max(...values): Node refuses that many arguments.
const largest = (values: readonly number[]): number =>
  values.reduce((a, b) => Math.max(a, b), Number.NEGATIVE_INFINITY);
const smallest = (values: readonly number[]): number =>
  values.reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);

const UNDECIDED_END = {
  result: "not-counted",
  reason: "cannot-tell",
} as const;

/** The result a mined hash gives a run that was not decided before. */
function resultOfLanding(
  succeeded: boolean,
  isPublic: boolean,
  inTime: boolean
): Pick<BundleStepRun, "result" | "reason"> {
  if (isPublic) {
    return {
      result: "not-counted",
      reason: succeeded ? "public-won" : "public-lost",
    };
  }
  if (!succeeded) {
    return { result: "not-counted", reason: "reverted" };
  }
  return inTime ? { result: "won", reason: null } : UNDECIDED_END;
}

/** The landed run's row: cost and day, and its result unless its step had decided one. */
function landedColumns(
  row: WholeRow,
  use: Extract<NonceUse, { kind: "ours" }>,
  publicHash: string | null
) {
  const { mined } = use;
  const inTime =
    publicHash !== null ||
    (row.lastTargetBlock !== null && mined.blockNumber <= row.lastTargetBlock);
  const landedHash = mined.hash.toLowerCase();
  const signed = row.blocks.filter(
    (block) => block.hash.toLowerCase() === landedHash
  );
  const bundleHash = signed.find(
    (block) => block.number === mined.blockNumber
  )?.bundleHash;
  return {
    landedHash,
    landedBlock: mined.blockNumber,
    landedOk: mined.succeeded,
    landedLate: !(row.undecided && inTime),
    ...((sawLanding(row) || row.sendOutcome === "public-pending") && {
      sendOutcome: mined.succeeded ? "included" : "reverted",
    }),
    gasUsed: mined.gasUnits?.toString() ?? null,
    baseFeeWei: use.baseFeeWei?.toString() ?? null,
    paidWei: mined.feeWei.toString(),
    paidAt: use.minedAt,
    bundleHash: bundleHash ?? null,
    ...(publicHash && { publicHash }),
    // The tip is part of the signed transaction, whichever block takes it.
    ...(signed[0] && { tipWei: signed[0].tipWei }),
    ...(row.undecided &&
      resultOfLanding(mined.succeeded, publicHash !== null, inTime)),
  };
}

/** The public copy this row's own step sent at the nonce, if one went out. */
function publicHashOf(
  row: Pick<BundleStepRun, "ref" | "hashes" | "publicHash">,
  pending: PendingRow | undefined
): string | null {
  if (row.publicHash) {
    return row.publicHash;
  }
  const copies = (pending?.bundleRuns ?? []).flatMap((run) =>
    row.ref !== null &&
    hashesOfStep([run], row.ref).length > 0 &&
    run.public &&
    run.public.accepted !== false &&
    row.hashes.includes(run.public.hash.toLowerCase())
      ? [run.public.hash.toLowerCase()]
      : []
  );
  return copies.at(-1) ?? null;
}

/** A row's hashes, and those its step signed at the nonce whose write to the row failed. */
function allHashes(
  row: Pick<BundleStepRun, "ref" | "hashes">,
  pending: PendingRow | undefined
): string[] {
  const recorded =
    row.ref === null ? [] : hashesOfStep(pending?.bundleRuns ?? [], row.ref);
  return [...new Set([...row.hashes, ...recorded])];
}

/**
 * What the step just saw mined, on its own row. The reserve stays open: the block
 * may still be reorganised, and the sweep confirms or corrects the row later.
 */
async function noteLanding(
  key: NonceKey,
  use: Extract<NonceUse, { kind: "ours" }>,
  pending: PendingRow | undefined,
  ref: string
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    const [own] = await tx
      .select(WHOLE_ROW)
      .from(bundleStepRuns)
      .where(and(atNonce(key), eq(bundleStepRuns.ref, ref)))
      .for("update");
    const row = own && { ...own, hashes: allHashes(own, pending) };
    if (
      !(row?.reserveOpen && row.hashes.includes(use.mined.hash.toLowerCase()))
    ) {
      return;
    }
    await tx
      .update(bundleStepRuns)
      .set({
        hashes: row.hashes,
        ...landedColumns(row, use, publicHashOf(row, pending)),
      })
      .where(eq(bundleStepRuns.id, row.id));
  });
}

/**
 * The one row that pays for the mined hash, and wins with it: the best of the
 * nonce's open rows, oldest first, that signed it, by the signs below.
 * `settleLateLanding` credits the run that lists the landing for the same reason;
 * `ownerOf` knows only the signers, so there the oldest is the best guess.
 */
async function payerOf(
  key: NonceKey,
  rows: readonly LightRow[],
  mined: MinedHash & { blockNumber: number },
  pending: PendingRow | undefined
): Promise<LightRow | undefined> {
  const hash = mined.hash.toLowerCase();
  const signers = rows.filter((row) => row.hashes.includes(hash));
  if (signers.length < 2) {
    return signers[0];
  }
  const block = [{ number: mined.blockNumber, hash }];
  const offeredRows = await db
    .select({ id: bundleStepRuns.id })
    .from(bundleStepRuns)
    .where(
      and(
        atNonce(key),
        isOpen,
        // A run cut off before its blocks were stored offered it for any block up to its last.
        sql`CASE WHEN ${bundleStepRuns.blocks} = '[]'::jsonb
          THEN ${bundleStepRuns.lastTargetBlock} >= ${mined.blockNumber}
          ELSE ${bundleStepRuns.blocks} @> ${JSON.stringify(block)}::jsonb END`
      )
    );
  const offered = new Set(offeredRows.map((row) => row.id));
  // Strongest sign first; each outweighs all that follow.
  const rank = (row: LightRow): number =>
    [
      offered.has(row.id),
      row.landedHash === hash,
      sawLanding(row),
      publicHashOf(row, pending) === hash,
      row.undecided,
    ].reduce((sum, sign) => sum * 2 + Number(sign), 0);
  // The sort is stable and the rows come oldest first.
  return signers.toSorted((a, b) => rank(b) - rank(a))[0];
}

// The offer is the first block's again, where a landing had put its own; after a repeat at the nonce, the first signing's.
const LANDING_TAKEN_BACK = {
  ...NO_LANDING,
  tipWei: sql`CASE WHEN ${bundleStepRuns.landedHash} IS NULL THEN ${bundleStepRuns.tipWei} ELSE coalesce((${bundleStepRuns.blocks} -> 0 ->> 'tipWei')::numeric, ${bundleStepRuns.tipWei}) END`,
};

// What closes a row that pays nothing: a landing it had, and the step's word for it, go too.
const LANDING_LOST = {
  ...LANDING_TAKEN_BACK,
  result: sql`CASE WHEN ${undecided} THEN ${UNDECIDED_END.result} ELSE ${bundleStepRuns.result} END`,
  reason: sql`CASE WHEN ${undecided} THEN ${UNDECIDED_END.reason} ELSE ${bundleStepRuns.reason} END`,
  sendOutcome: sql`CASE WHEN ${bundleStepRuns.sendOutcome} IN ('included', 'reverted', 'public-pending') THEN 'not-checked' ELSE ${bundleStepRuns.sendOutcome} END`,
};

const CLOSED = {
  reserveOpen: false,
  settledAt: sql`clock_timestamp()`,
};

/** The steps that signed at the nonce according to its record, which keeps the newest few. */
const recordedRefs = (pending: PendingRow | undefined): string[] =>
  (pending?.bundleRuns ?? []).flatMap((entry) => {
    const step = bundleEntryStep(entry);
    return step && entry.hashes.length > 0 ? [bundleStepRef(step)] : [];
  });

/** Gives open rows the hashes that only the nonce record has: their own write failed. */
async function adoptRecorded(
  tx: Tx,
  key: NonceKey,
  pending: PendingRow | undefined
): Promise<void> {
  const refs = recordedRefs(pending);
  if (refs.length === 0) {
    return;
  }
  const rows = await tx
    .select({
      id: bundleStepRuns.id,
      ref: bundleStepRuns.ref,
      hashes: bundleStepRuns.hashes,
    })
    .from(bundleStepRuns)
    .where(and(atNonce(key), isOpen, inArray(bundleStepRuns.ref, refs)))
    .orderBy(asc(bundleStepRuns.id))
    .for("update");
  for (const row of rows) {
    const hashes = allHashes(row, pending);
    if (hashes.length > row.hashes.length) {
      await tx
        .update(bundleStepRuns)
        .set({ hashes })
        .where(eq(bundleStepRuns.id, row.id));
    }
  }
}

/** Gives the mined hash's cost and win to its row, unless a closed row has them already; true when it did. */
async function closePayer(
  tx: Tx,
  key: NonceKey,
  use: Extract<NonceUse, { kind: "ours" }>,
  pending: PendingRow | undefined,
  payer: LightRow
): Promise<boolean> {
  const [row] = await tx
    .select(WHOLE_ROW)
    .from(bundleStepRuns)
    .where(and(eq(bundleStepRuns.id, payer.id), isOpen))
    .for("update");
  if (!row || (await settledLanding(tx, key))) {
    return false;
  }
  const publicHash = publicHashOf(
    { ...row, hashes: allHashes(row, pending) },
    pending
  );
  await tx
    .update(bundleStepRuns)
    .set({ ...landedColumns(row, use, publicHash), ...CLOSED })
    .where(eq(bundleStepRuns.id, row.id));
  return true;
}

/** The landing of a closed row at the nonce: proved blocks deep, so it used the nonce. */
async function settledLanding(
  from: Tx | typeof db,
  key: NonceKey
): Promise<string | null> {
  const [row] = await from
    .select({ hash: bundleStepRuns.landedHash })
    .from(bundleStepRuns)
    .where(
      and(
        atNonce(key),
        eq(bundleStepRuns.reserveOpen, false),
        isNotNull(bundleStepRuns.landedHash)
      )
    )
    .limit(1);
  return row?.hash ?? null;
}

/**
 * Closes the open rows at the nonce that signed something: `payer` with the cost
 * and the win, then the others, which cost nothing, in batches. False when the time
 * ended first: the next sweep goes on. A claim that signed nothing is left to
 * endUnsignedClaims, which ends it as not sent.
 */
async function closeNonce(
  key: NonceKey,
  use: NonceUse,
  pending: PendingRow | undefined,
  payer: LightRow | undefined,
  deadline: number
): Promise<boolean> {
  const paid = await sweepWrite(async (tx) => {
    await adoptRecorded(tx, key, pending);
    return use.kind === "ours" && payer
      ? await closePayer(tx, key, use, pending, payer)
      : false;
  });
  const usedBy = use.kind === "ours" ? use.mined.hash.toLowerCase() : use.hash;
  const rows = await db
    .select({ id: bundleStepRuns.id })
    .from(bundleStepRuns)
    .where(
      and(
        atNonce(key),
        isOpen,
        isSigned,
        // Its step can open it again meanwhile; the next sweep then gives it its cost again.
        payer && paid ? ne(bundleStepRuns.id, payer.id) : undefined
      )
    )
    .orderBy(asc(bundleStepRuns.id));
  for (let at = 0; at < rows.length; at += CLOSE_AT_ONCE) {
    if (at > 0 && Date.now() >= deadline) {
      return false;
    }
    // By id alone, so that the nonce's other rows are not read each time.
    const some = and(
      inArray(
        bundleStepRuns.id,
        rows.slice(at, at + CLOSE_AT_ONCE).map((row) => row.id)
      ),
      isOpen,
      isSigned
    );
    await sweepWrite(async (tx) => {
      // Locked in one order, so that two sweeps do not wait for each other.
      await tx
        .select({ id: bundleStepRuns.id })
        .from(bundleStepRuns)
        .where(some)
        .orderBy(asc(bundleStepRuns.id))
        .for("update");
      await tx
        .update(bundleStepRuns)
        .set({ ...LANDING_LOST, ...CLOSED, nonceUsedBy: usedBy })
        .where(some);
    });
  }
  return true;
}

/**
 * Takes back landings whose block was replaced: a few blocks on, the nonce is still
 * unused after it. A bundle whose block was never read is at its last target at the
 * latest; a public copy can land later, so it waits for the nonce.
 */
async function clearLostLandings(read: Reader, key: NonceKey): Promise<void> {
  const rows = await db
    .select()
    .from(bundleStepRuns)
    .where(
      and(
        atNonce(key),
        isOpen,
        or(
          isNotNull(bundleStepRuns.landedBlock),
          inArray(bundleStepRuns.sendOutcome, SAW_LANDING)
        )
      )
    );
  const blockOf = (row: BundleStepRun): number | null =>
    row.landedBlock ??
    (sawLanding(row) && row.publicHash === null ? row.lastTargetBlock : null);
  const landed = rows.filter((row) => blockOf(row) !== null);
  if (landed.length === 0) {
    return;
  }
  const head = await read((provider) => provider.getBlockNumber());
  const deep = head.value - NONCE_LAG_BLOCKS;
  // A block the chain has not reached an hour after the run is an organization's own RPC being wrong.
  const checkable = landed.filter(
    (row) =>
      (blockOf(row) ?? 0) <= deep || Date.now() - row.lastAt.getTime() > HOUR_MS
  );
  if (checkable.length === 0) {
    return;
  }
  const block = Math.min(
    largest(checkable.map((row) => blockOf(row) ?? 0)),
    deep
  );
  const count = await read((provider) =>
    provider.getTransactionCount(key.walletAddress, block)
  );
  if (count.value > key.nonce) {
    return;
  }
  await sweepWrite((tx) =>
    tx
      .update(bundleStepRuns)
      .set({
        ...LANDING_TAKEN_BACK,
        ...UNDECIDED_END,
        sendOutcome: "not-checked",
      })
      .where(
        and(
          isOpen,
          inArray(
            bundleStepRuns.id,
            checkable.map((row) => row.id)
          )
        )
      )
  );
}

/** The step's own landing, read on KeeperHub's endpoints; a hash its row did not sign is left alone. */
export async function settleLive(
  key: NonceKey,
  live: { ref: string; hash: string },
  deadline: number
): Promise<void> {
  const hash = live.hash.toLowerCase();
  const pending = await pendingRowAt(key);
  const read = await platformReader(key.chainId);
  const { mined } = await findMinedHash(
    [hash],
    async (each) =>
      (await read((provider) => provider.getTransactionReceipt(each))).value,
    deadline
  );
  const use = mined && (await oursAt(read, mined));
  if (use?.kind === "ours") {
    await noteLanding(key, use, pending, live.ref);
  }
}

/** Every hash signed at the nonce: landings on record first, then the newest, which is the likeliest to have landed. */
function hashesToRead(
  rows: readonly LightRow[],
  pending: PendingRow | undefined
): string[] {
  const signed = rows
    .toSorted((a, b) => b.lastAt.getTime() - a.lastAt.getTime())
    .flatMap((row) => row.hashes);
  const ours = new Set(signed);
  const landed = [
    ...rows.map((row) => row.landedHash),
    pending?.status === "confirmed" ? pending.txHash.toLowerCase() : null,
  ].filter((hash) => hash !== null && ours.has(hash)) as string[];
  return [...new Set([...landed, ...signed])];
}

/**
 * Reads what happened at one nonce and closes its open rows. "unused": the nonce
 * is still free, so they stay open; "unread": what used it could not be proved,
 * a read failed, or the time ended before every row was closed.
 * Reads the chain first and holds no lock while it does.
 */
export async function settleNonce(
  key: NonceKey,
  options: {
    deadline: number;
    // Shared by a sweep: one count per wallet, and the head it was read at.
    minedCount?: (read: Reader) => Promise<Answer<number>>;
    read?: Reader;
  }
): Promise<"unused" | "unread" | "closed"> {
  const { deadline } = options;
  const pending = await pendingRowAt(key);
  const [signed] = await db
    .select({ id: bundleStepRuns.id })
    .from(bundleStepRuns)
    .where(and(atNonce(key), isOpen, isSigned))
    .limit(1);
  if (!signed) {
    return "unread";
  }
  const close = async (use: NonceUse, payer?: LightRow) =>
    (await closeNonce(key, use, pending, payer, deadline))
      ? ("closed" as const)
      : ("unread" as const);
  // Only a landing ends the others unread. Another use noted on a closed row can be the transaction of a row opened since.
  const settled = await settledLanding(db, key);
  if (settled) {
    return await close({ kind: "other", hash: settled });
  }
  const read = options.read ?? (await platformReader(key.chainId));
  const count = options.minedCount
    ? await options.minedCount(read)
    : await read((provider) => laggedMinedCount(provider, key.walletAddress));
  if (count.value <= key.nonce) {
    await clearLostLandings(read, key);
    return "unused";
  }
  const open = await db
    .select(LIGHT_ROW)
    .from(bundleStepRuns)
    .where(and(atNonce(key), isOpen))
    .orderBy(asc(bundleStepRuns.firstAt), asc(bundleStepRuns.id));
  const rows = open
    .map((row) => ({ ...row, hashes: allHashes(row, pending) }))
    .filter((row) => row.hashes.length > 0);
  const hashes = hashesToRead(rows, pending);
  if (hashes.length === 0) {
    return "unread";
  }
  let oneEndpoint = true;
  const scan = (some: readonly string[]) =>
    findMinedHash(
      some,
      async (hash) => {
        const receipt = await read((provider) =>
          provider.getTransactionReceipt(hash)
        );
        oneEndpoint &&= receipt.endpoint === count.endpoint;
        return receipt.value;
      },
      deadline
    );
  const scanRest = async (): ReturnType<typeof scan> => {
    for (let at = FIRST_RECEIPTS; at < hashes.length; at += RECEIPTS_AT_ONCE) {
      const answers = await Promise.all(
        hashes.slice(at, at + RECEIPTS_AT_ONCE).map((hash) => scan([hash]))
      );
      const ended = answers.find((each) => each.mined || !each.complete);
      if (ended) {
        return answers.find((each) => each.mined) ?? ended;
      }
    }
    return { complete: true };
  };
  let { mined, complete } = await scan(hashes.slice(0, FIRST_RECEIPTS));
  if (!(mined || complete)) {
    return "unread";
  }
  const ours = new Set(hashes);
  let use: NonceUse | OursFound | "no-old-state" | undefined;
  if (!mined) {
    use = await searchOtherUse(read, key, rows, pending, ours, deadline);
    // Without an answer every receipt is read after all.
    if (typeof use !== "object" || use.kind === "ours-found") {
      ({ mined, complete } = await (typeof use === "object"
        ? scan([use.hash])
        : scanRest()));
      if (!(mined || complete)) {
        return "unread";
      }
    }
  }
  if (mined) {
    use = await oursAt(read, mined);
  } else {
    // A landing of ours is on record: a receipt that is missing now does not undo it.
    const landedBefore =
      rows.some(sawLanding) ||
      (pending?.status === "confirmed" &&
        ours.has(pending.txHash.toLowerCase()));
    const lastAt = largest(rows.map((row) => row.lastAt.getTime()));
    const searchGaveUp =
      use === "no-old-state" || (!use && Date.now() - lastAt > DAY_MS);
    // The search will not get further: old state is gone, or a day of tries failed. Then the rule for a replaced bundle row decides.
    if (
      searchGaveUp &&
      !landedBefore &&
      Date.now() < deadline &&
      provedReplaced({
        scanComplete: complete,
        nonceEndpointOnly: oneEndpoint,
        minedCount: count.value,
        nonce: key.nonce,
        submittedAt: new Date(lastAt),
        now: Date.now(),
      })
    ) {
      use = { kind: "other", hash: null };
    }
  }
  if (!use || typeof use === "string" || use.kind === "ours-found") {
    return "unread";
  }
  return await close(
    use,
    use.kind === "ours"
      ? await payerOf(key, rows, use.mined, pending)
      : undefined
  );
}

/** The search for another use near the rows' blocks; undefined when it cannot tell, any other failed read included. */
async function searchOtherUse(
  read: Reader,
  key: NonceKey,
  rows: readonly LightRow[],
  pending: PendingRow | undefined,
  ours: ReadonlySet<string>,
  deadline: number
): Promise<OtherUse | OursFound | "no-old-state" | undefined> {
  const firstTargets = rows.flatMap((row) => row.firstTarget ?? []);
  try {
    const head = await read((provider) => provider.getBlockNumber());
    return await otherUse(
      read,
      key,
      pending?.status === "confirmed" ? pending.txHash : undefined,
      // Each run signed with the nonce unused, so the newest run's first target is near; the last blocks may still be reorganised.
      {
        from: largest(firstTargets) - NONCE_SEARCH_WINDOW_BLOCKS,
        widest: smallest(firstTargets) - NONCE_SEARCH_WINDOW_BLOCKS,
        to: head.value - NONCE_LAG_BLOCKS,
      },
      ours,
      deadline
    );
  } catch (error) {
    return error instanceof OldStateMissing ? "no-old-state" : undefined;
  }
}

const cutOffBefore = (now: Date): Date => new Date(now.getTime() - CUT_OFF_MS);

/** Claims of steps cut off before they signed: the reserve is given back. */
async function endUnsignedClaims(now: Date, deadline: number): Promise<void> {
  const unsigned = and(
    isOpen,
    eq(bundleStepRuns.hashes, sql`'[]'::jsonb`),
    lt(bundleStepRuns.lastAt, cutOffBefore(now))
  );
  const claims = await db
    .select({ id: bundleStepRuns.id })
    .from(bundleStepRuns)
    .where(unsigned)
    .orderBy(asc(bundleStepRuns.lastAt))
    .limit(SWEEP_CLAIMS);
  for (const { id } of claims) {
    if (Date.now() >= deadline) {
      return;
    }
    try {
      await endUnsignedClaim(id, unsigned);
    } catch (error) {
      logWarn("[Bundle] An unsigned claim could not be given back", {
        error: errorCode(error),
      });
    }
  }
}

// A run that sent nothing has no offer.
const NO_OFFER = {
  chainId: null,
  walletAddress: null,
  nonce: null,
  lastTargetBlock: null,
  tipWei: null,
  maxFeeWei: null,
  projectedBaseFeeWei: null,
  gasEstimate: null,
  gasLimit: null,
  highestCostWei: null,
};

async function endUnsignedClaim(
  id: string,
  unsigned: SQL | undefined
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    const [row] = await tx
      .select()
      .from(bundleStepRuns)
      .where(and(eq(bundleStepRuns.id, id), unsigned))
      .for("update");
    // Signed after all: the nonce record has its hashes.
    if (!row || (await adoptSigned(tx, row))) {
      return;
    }
    // A repeat of a run that did send is not a run that sent nothing.
    const [sent] =
      row.ref === null
        ? []
        : await tx
            .select({ id: bundleStepRuns.id })
            .from(bundleStepRuns)
            .where(and(eq(bundleStepRuns.ref, row.ref), isSigned))
            .limit(1);
    if (sent) {
      await tx.delete(bundleStepRuns).where(eq(bundleStepRuns.id, id));
      return;
    }
    await tx
      .update(bundleStepRuns)
      .set({
        ref: null,
        countedRefs: row.ref === null ? [] : [row.ref],
        result: "not-sent",
        reason: "refused",
        notSentDetail: "The step was cut off before it sent anything",
        reserveOpen: false,
        ...NO_OFFER,
      })
      .where(eq(bundleStepRuns.id, id));
  });
}

/** Signed runs at the nonce whose step was cut off; only once the nonce was read and is still free. */
async function endCutOffRuns(key: NonceKey, now: Date): Promise<void> {
  await sweepWrite((tx) =>
    tx
      .update(bundleStepRuns)
      .set(UNDECIDED_END)
      .where(
        and(
          atNonce(key),
          isOpen,
          isNull(bundleStepRuns.result),
          lt(bundleStepRuns.lastAt, cutOffBefore(now))
        )
      )
  );
}

/** Puts the nonce at the end of the queue; a failure only means it is looked at again sooner. */
async function noteCheck(key: NonceKey, now: Date): Promise<void> {
  try {
    await sweepWrite((tx) =>
      tx
        .update(bundleStepRuns)
        .set({ checkedAt: now })
        .where(
          eq(
            bundleStepRuns.id,
            tx
              .select({ id: sql`min(${bundleStepRuns.id})` })
              .from(bundleStepRuns)
              .where(and(atNonce(key), isOpen, isSigned))
          )
        )
    );
  } catch (error) {
    logWarn("[Bundle] A nonce's check could not be noted", {
      chain_id: String(key.chainId),
      error: errorCode(error),
    });
  }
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
  await endUnsignedClaims(now, deadline);
  // Written to one row of the nonce only: it can have thousands.
  const checked = sql`coalesce(max(${bundleStepRuns.checkedAt}), 'epoch'::timestamptz)`;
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
    .where(and(isOpen, isSigned))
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
  const counts = new Map<string, Promise<Answer<number>>>();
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
      if (ended === "unused") {
        await endCutOffRuns(key, now);
      }
    } catch (error) {
      logWarn("[Bundle] A run's nonce could not be read; its reserve stays", {
        chain_id: String(chainId),
        error: errorCode(error),
      });
    }
    await noteCheck(key, now);
  }
  return summary;
}
