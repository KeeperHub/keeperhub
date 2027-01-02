/**
 * The rows of bundle_step_runs, as strict writes: each throws when it cannot be
 * made. run-recorder.ts wraps them so that a failure never stops a send.
 *
 * Locks: the step's row in bundle_steps first, then its runs; the nonce record's
 * transaction takes only the run's own row.
 */
import "server-only";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type BundleFeeMode,
  type BundleNotCountedReason,
  type BundleNotSentReason,
  type BundleRun,
  type BundleRunBlock,
  type BundleRunResult,
  type BundleStepRun,
  bundleStepRuns,
  bundleSteps,
  type NewBundleStepRun,
  pendingTransactions,
} from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";
import { bundleStepRef } from "@/lib/execute/value-ledger";
import { bundleEntryStep } from "@/lib/web3/send-mode";
import type { NonceKey } from "./bundle-history";

/** One run of a bundle step: its key (bundleStepRef) and the step it belongs to. */
export type BundleRunKey = {
  ref: string;
  organizationId: string;
  workflowId: string;
  nodeId: string;
  stepName: string;
  executionId: string;
  sendMode: string;
  feeMode: BundleFeeMode;
};

/** What the run is about to sign, known once the nonce and the fees are. */
export type BundleOffer = {
  chainId: number;
  walletAddress: string;
  nonce: number;
  lastTargetBlock: number;
  tipWei: bigint;
  maxFeeWei: bigint;
  projectedBaseFeeWei: bigint | null;
  gasEstimate: bigint;
  gasLimit: bigint;
};

// A wait for another run of the step, or a slow statement, gives up after these.
const LOCK_TIMEOUT_MS = 1000;
const STATEMENT_TIMEOUT_MS = 1500;
// Each of the two statements in the nonce record's transaction: about 300 ms in all.
const SIGNED_STATEMENT_MS = 150;

const STEP_NAME_MAX = 200;

// Refs a shared row remembers. A repeat comes from the same run, so its ref is among the newest.
const COUNTED_REFS = 50;
// How far back a shared row that counted this run can be: a run is long over by then.
// now(), not CLOCK: only a value fixed for the statement can use the index.
const COUNTED_SINCE = sql`now() - interval '1 hour'`;

// The order of the rows follows the lock, not each transaction's start.
const CLOCK = sql`clock_timestamp()`;

/** Bounds every statement left in this transaction. */
export async function boundStatements(
  tx: Tx,
  lockMs = LOCK_TIMEOUT_MS,
  statementMs = STATEMENT_TIMEOUT_MS
): Promise<void> {
  await tx.execute(
    sql`SELECT set_config('lock_timeout', ${`${lockMs}ms`}, true), set_config('statement_timeout', ${`${statementMs}ms`}, true)`
  );
}

/** The run's row at one nonce. */
const ownRow = (run: BundleRunKey, key: NonceKey) =>
  and(
    eq(bundleStepRuns.ref, run.ref),
    eq(bundleStepRuns.walletAddress, key.walletAddress.toLowerCase()),
    eq(bundleStepRuns.chainId, key.chainId),
    eq(bundleStepRuns.nonce, key.nonce)
  );

/** The hashes the nonce record holds for one step run. */
export function hashesOfStep(
  entries: readonly BundleRun[],
  ref: string
): string[] {
  const own = entries.filter((entry) => {
    const step = bundleEntryStep(entry);
    return step !== undefined && bundleStepRef(step) === ref;
  });
  return [
    ...new Set(
      own.flatMap((entry) => entry.hashes.map((hash) => hash.toLowerCase()))
    ),
  ];
}

/** What the run signed at the nonce according to the nonce record, which is written before anything is sent. */
async function signedAt(tx: Tx, ref: string, key: NonceKey): Promise<string[]> {
  const [row] = await tx
    .select({ bundleRuns: pendingTransactions.bundleRuns })
    .from(pendingTransactions)
    .where(
      and(
        eq(pendingTransactions.walletAddress, key.walletAddress.toLowerCase()),
        eq(pendingTransactions.chainId, key.chainId),
        eq(pendingTransactions.nonce, key.nonce)
      )
    );
  return hashesOfStep(row?.bundleRuns ?? [], ref);
}

type KeyedRun = Pick<
  BundleStepRun,
  "id" | "ref" | "hashes" | "walletAddress" | "chainId" | "nonce"
>;

/** Gives a row without hashes the ones the nonce record has for it; false when nothing was signed. */
export async function adoptSigned(
  tx: Tx,
  row: KeyedRun,
  blocks: readonly BundleRunBlock[] = []
): Promise<boolean> {
  const { ref, walletAddress, chainId, nonce } = row;
  if (row.hashes.length > 0) {
    return true;
  }
  if (
    ref === null ||
    walletAddress === null ||
    chainId === null ||
    nonce === null
  ) {
    return false;
  }
  const hashes = await signedAt(tx, ref, { walletAddress, chainId, nonce });
  if (hashes.length === 0) {
    return false;
  }
  const signed = blocks.filter((block) =>
    hashes.includes(block.hash.toLowerCase())
  );
  await tx
    .update(bundleStepRuns)
    .set({
      hashes,
      ...(signed.length > 0 && {
        blocks: [...signed],
        tipWei: signed[0].tipWei,
      }),
    })
    .where(eq(bundleStepRuns.id, row.id));
  return true;
}

/** The step's row, locked until the transaction ends; added when missing. */
async function lockStep(tx: Tx, run: BundleRunKey): Promise<void> {
  const { workflowId, nodeId, organizationId } = run;
  const stepName = run.stepName.slice(0, STEP_NAME_MAX);
  await tx
    .insert(bundleSteps)
    .values({ workflowId, nodeId, organizationId, stepName })
    .onConflictDoUpdate({
      target: [bundleSteps.workflowId, bundleSteps.nodeId],
      set: { organizationId, stepName, updatedAt: CLOCK, goneSince: null },
    });
}

/** The step's newest row; `counted`: the newest shared one that counted this run. */
async function newestRun(
  tx: Tx,
  run: BundleRunKey,
  counted = false
): Promise<
  | Pick<
      BundleStepRun,
      | "id"
      | "ref"
      | "result"
      | "reason"
      | "notSentDetail"
      | "executionId"
      | "runs"
      | "countedRefs"
      | "sendMode"
      | "feeMode"
    >
  | undefined
> {
  const [newest] = await tx
    .select({
      id: bundleStepRuns.id,
      ref: bundleStepRuns.ref,
      result: bundleStepRuns.result,
      reason: bundleStepRuns.reason,
      notSentDetail: bundleStepRuns.notSentDetail,
      executionId: bundleStepRuns.executionId,
      runs: bundleStepRuns.runs,
      countedRefs: bundleStepRuns.countedRefs,
      sendMode: bundleStepRuns.sendMode,
      feeMode: bundleStepRuns.feeMode,
    })
    .from(bundleStepRuns)
    .where(
      and(
        eq(bundleStepRuns.organizationId, run.organizationId),
        eq(bundleStepRuns.workflowId, run.workflowId),
        eq(bundleStepRuns.nodeId, run.nodeId),
        ...(counted
          ? [
              sql`${bundleStepRuns.lastAt} > ${COUNTED_SINCE}`,
              sql`${bundleStepRuns.countedRefs} @> jsonb_build_array(${run.ref}::text)`,
            ]
          : [])
      )
    )
    .orderBy(desc(bundleStepRuns.lastAt))
    .limit(1);
  return newest;
}

/** A repeat of a run that was counted as not sent and now sends: it leaves the shared row. */
async function leaveSharedRow(tx: Tx, run: BundleRunKey): Promise<void> {
  const shared = await newestRun(tx, run, true);
  if (!shared) {
    return;
  }
  if (shared.runs <= 1) {
    await tx.delete(bundleStepRuns).where(eq(bundleStepRuns.id, shared.id));
    return;
  }
  const countedRefs = shared.countedRefs.filter((ref) => ref !== run.ref);
  // The row names its last run, which a ref starts with; the run that leaves it now sends.
  const last = countedRefs.at(-1);
  await tx
    .update(bundleStepRuns)
    .set({
      runs: shared.runs - 1,
      countedRefs,
      ...(last && { executionId: last.slice(0, last.indexOf(":")) }),
    })
    .where(eq(bundleStepRuns.id, shared.id));
}

function offerColumns(offer: BundleOffer) {
  return {
    chainId: offer.chainId,
    walletAddress: offer.walletAddress.toLowerCase(),
    nonce: offer.nonce,
    lastTargetBlock: offer.lastTargetBlock,
    tipWei: offer.tipWei.toString(),
    maxFeeWei: offer.maxFeeWei.toString(),
    projectedBaseFeeWei: offer.projectedBaseFeeWei?.toString() ?? null,
    gasEstimate: offer.gasEstimate.toString(),
    gasLimit: offer.gasLimit.toString(),
    highestCostWei: (offer.gasLimit * offer.maxFeeWei).toString(),
    reserveOpen: true,
  } satisfies Partial<NewBundleStepRun>;
}

// What a landing leaves on a row; cleared when that landing turns out not to stand.
export const NO_LANDING = {
  landedHash: null,
  landedBlock: null,
  landedOk: null,
  landedLate: false,
  gasUsed: null,
  baseFeeWei: null,
  paidWei: null,
  paidAt: null,
  bundleHash: null,
} satisfies Partial<NewBundleStepRun>;

/** The run's rows, locked. */
function ownRows(tx: Tx, run: BundleRunKey): Promise<KeyedRun[]> {
  return tx
    .select({
      id: bundleStepRuns.id,
      ref: bundleStepRuns.ref,
      hashes: bundleStepRuns.hashes,
      walletAddress: bundleStepRuns.walletAddress,
      chainId: bundleStepRuns.chainId,
      nonce: bundleStepRuns.nonce,
    })
    .from(bundleStepRuns)
    .where(eq(bundleStepRuns.ref, run.ref))
    .for("update");
}

const isAt = (row: KeyedRun, key: NonceKey): boolean =>
  row.nonce === key.nonce &&
  row.chainId === key.chainId &&
  row.walletAddress === key.walletAddress.toLowerCase();

/**
 * The run's row with its reserve. A repeat takes over a row that signed nothing,
 * and gets one of its own at a new nonce when the earlier one was signed.
 * "already-signed": the run signed at this nonce before, so no row changed.
 */
export async function claimRun(
  run: BundleRunKey,
  offer: BundleOffer
): Promise<"claimed" | "already-signed"> {
  return await db.transaction(async (tx) => {
    await boundStatements(tx);
    await lockStep(tx, run);
    await leaveSharedRow(tx, run);
    const unsigned: KeyedRun[] = [];
    for (const row of await ownRows(tx, run)) {
      if (!(await adoptSigned(tx, row))) {
        unsigned.push(row);
      } else if (isAt(row, offer)) {
        return "already-signed";
      }
    }
    const columns = offerColumns(offer);
    const own = unsigned.find((row) => isAt(row, offer)) ?? unsigned[0];
    if (own) {
      await tx
        .update(bundleStepRuns)
        .set({ ...columns, lastAt: CLOCK, checkedAt: null })
        .where(eq(bundleStepRuns.id, own.id));
      return "claimed";
    }
    await tx
      .insert(bundleStepRuns)
      .values({ ...rowOf(run), ...columns, firstAt: CLOCK, lastAt: CLOCK });
    return "claimed";
  });
}

const rowOf = (run: BundleRunKey) => ({
  ...run,
  stepName: run.stepName.slice(0, STEP_NAME_MAX),
});

/** Blocks added to the ones a row has; one it has already gets what was found out since. */
function joinBlocks(
  had: readonly BundleRunBlock[],
  more: readonly BundleRunBlock[]
): BundleRunBlock[] {
  const byKey = new Map<string, BundleRunBlock>();
  for (const block of [...had, ...more]) {
    const key = `${block.number}:${block.hash.toLowerCase()}`;
    byKey.set(key, { ...byKey.get(key), ...block });
  }
  return [...byKey.values()];
}

/**
 * The signed hashes, in the transaction that records the nonce. Adds the row if
 * the claim left none; what the run signed earlier at this nonce is kept.
 */
export async function recordSigned(
  tx: Tx,
  run: BundleRunKey,
  offer: BundleOffer,
  signed: BundleRunBlock[]
): Promise<void> {
  const columns = {
    ...offerColumns(offer),
    // Targets passed while signing are gone: the first and last that were really signed.
    ...(signed.length > 0 && {
      tipWei: signed[0].tipWei,
      lastTargetBlock: Math.max(...signed.map((block) => block.number)),
    }),
  };
  const hashes = signed.map((block) => block.hash.toLowerCase());
  const [own] = await tx
    .select()
    .from(bundleStepRuns)
    .where(ownRow(run, offer))
    .for("update");
  if (!own) {
    await tx.insert(bundleStepRuns).values({
      ...rowOf(run),
      ...columns,
      hashes: [...new Set(hashes)],
      blocks: signed,
      firstAt: CLOCK,
      lastAt: CLOCK,
    });
    return;
  }
  const sentBefore = own.hashes.length > 0;
  const earlierCost = BigInt((sentBefore && own.highestCostWei) || 0);
  const cost = BigInt(columns.highestCostWei);
  await tx
    .update(bundleStepRuns)
    .set({
      ...columns,
      ...NO_LANDING,
      highestCostWei: (earlierCost > cost ? earlierCost : cost).toString(),
      lastTargetBlock: Math.max(
        columns.lastTargetBlock,
        (sentBefore && own.lastTargetBlock) || 0
      ),
      hashes: [...new Set([...own.hashes, ...hashes])],
      blocks: joinBlocks(own.blocks, signed),
      result: null,
      reason: null,
      sendOutcome: null,
      settledAt: null,
      nonceUsedBy: null,
      lastAt: CLOCK,
    })
    .where(eq(bundleStepRuns.id, own.id));
}

/**
 * What the end of a step makes up for when its claim or its hashes' write failed:
 * the run leaves the rows that say it sent nothing, and gets its own (`stored`: it has one).
 */
export async function recordSignedLate(
  run: BundleRunKey,
  offer: BundleOffer,
  signed: BundleRunBlock[],
  stored: boolean
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    await lockStep(tx, run);
    await leaveSharedRow(tx, run);
    for (const row of await ownRows(tx, run)) {
      if (!(isAt(row, offer) || (await adoptSigned(tx, row)))) {
        await tx.delete(bundleStepRuns).where(eq(bundleStepRuns.id, row.id));
      }
    }
    if (!stored) {
      await recordSigned(tx, run, offer, signed);
    }
  });
}

/** `recordSigned` inside the nonce record: a savepoint, so a failure leaves that record whole, and a short limit. */
export async function recordSignedWithNonce(
  tx: Tx,
  run: BundleRunKey,
  offer: BundleOffer,
  signed: BundleRunBlock[]
): Promise<void> {
  await tx.transaction(async (inner) => {
    await boundStatements(inner, SIGNED_STATEMENT_MS, SIGNED_STATEMENT_MS);
    await recordSigned(inner, run, offer, signed);
  });
}

/** What a step that says it sent nothing had prepared, and which failure "refused" was. */
export type NotSentFacts = {
  offer?: BundleOffer;
  blocks?: BundleRunBlock[];
  detail?: string;
};

/**
 * A run that sent nothing: its claim is given back, and it joins the step's
 * newest row when that has the same reason, else starts a new shared row.
 * Counted once per ref. A run whose signed hashes are in the nonce record may
 * have been sent, whatever the step says: its row keeps them and its reserve.
 */
export async function recordNotSent(
  run: BundleRunKey,
  reason: BundleNotSentReason,
  facts: NotSentFacts = {}
): Promise<void> {
  const { offer, blocks = [] } = facts;
  const detail = facts.detail ?? null;
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    await lockStep(tx, run);
    let sent = false;
    const own = await ownRows(tx, run);
    for (const row of own) {
      if (await adoptSigned(tx, row, blocks)) {
        sent = true;
      } else {
        await tx.delete(bundleStepRuns).where(eq(bundleStepRuns.id, row.id));
      }
    }
    if (offer && !own.some((row) => isAt(row, offer))) {
      const hashes = await signedAt(tx, run.ref, offer);
      if (hashes.length > 0) {
        await tx.insert(bundleStepRuns).values({
          ...rowOf(run),
          ...offerColumns(offer),
          hashes,
          blocks: blocks.filter((block) =>
            hashes.includes(block.hash.toLowerCase())
          ),
          firstAt: CLOCK,
          lastAt: CLOCK,
        });
        sent = true;
      }
    }
    if (sent || (await newestRun(tx, run, true))) {
      return;
    }
    const last = await newestRun(tx, run);
    if (
      last?.ref === null &&
      last.result === "not-sent" &&
      last.reason === reason &&
      last.notSentDetail === detail &&
      last.sendMode === run.sendMode &&
      last.feeMode === run.feeMode
    ) {
      const joined = await tx
        .update(bundleStepRuns)
        .set({
          runs: last.runs + 1,
          countedRefs: [...last.countedRefs, run.ref].slice(-COUNTED_REFS),
          executionId: run.executionId,
          stepName: rowOf(run).stepName,
          lastAt: CLOCK,
        })
        .where(eq(bundleStepRuns.id, last.id))
        .returning({ id: bundleStepRuns.id });
      // The purge may have deleted it since it was read: then a new row.
      if (joined.length > 0) {
        return;
      }
    }
    await tx.insert(bundleStepRuns).values({
      ...rowOf(run),
      ref: null,
      countedRefs: [run.ref],
      result: "not-sent",
      reason,
      notSentDetail: detail,
      firstAt: CLOCK,
      lastAt: CLOCK,
    });
  });
}

/** How a sent run ended for its step; a later landing can still cost money. */
export type BundleRunEnding = {
  result: Exclude<BundleRunResult, "not-sent">;
  reason: BundleNotCountedReason | null;
  sendOutcome: string;
  publicHash?: string;
  builders: { name: string; accepted: boolean | null }[];
  blocks?: BundleRunBlock[];
};

/** The price the run's amounts are shown at, also a later landing's: the first one stays. */
export async function recordEthPrice(
  run: BundleRunKey,
  key: NonceKey,
  usd: string
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    await tx
      .update(bundleStepRuns)
      .set({ ethPriceUsd: usd })
      .where(and(ownRow(run, key), isNull(bundleStepRuns.ethPriceUsd)));
  });
}

/** What a step says of a run whose nonce the sweep has closed: the chain's answer stays. */
function closedOutcome(landedOk: boolean | null, said: string): string {
  if (landedOk !== null) {
    return landedOk ? "included" : "reverted";
  }
  return ["public-pending", "included", "reverted"].includes(said)
    ? "not-checked"
    : said;
}

/** Stores how a sent run ended. A result its landing already decided stays. */
export async function recordEnding(
  run: BundleRunKey,
  key: NonceKey,
  ending: BundleRunEnding
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    const [row] = await tx
      .select()
      .from(bundleStepRuns)
      .where(ownRow(run, key))
      .for("update");
    if (!row) {
      return;
    }
    const undecided =
      row.result === null ||
      row.reason === "public-pending" ||
      // The sweep took the run for cut off while its step still ran; once closed, its landing is another run's.
      (row.reserveOpen && row.sendOutcome === null && row.landedHash === null);
    await tx
      .update(bundleStepRuns)
      .set({
        sendOutcome: row.reserveOpen
          ? ending.sendOutcome
          : closedOutcome(row.landedOk, ending.sendOutcome),
        builders: ending.builders,
        ...(ending.publicHash && {
          publicHash: ending.publicHash.toLowerCase(),
        }),
        ...(ending.blocks && {
          blocks: joinBlocks(row.blocks, ending.blocks),
        }),
        ...(undecided && { result: ending.result, reason: ending.reason }),
      })
      .where(eq(bundleStepRuns.id, row.id));
  });
}
