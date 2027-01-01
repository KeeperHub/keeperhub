/**
 * The rows of bundle_step_runs, as strict writes: each throws when it cannot be
 * made. Manual fee wraps them so that a failure never stops a send
 * (run-recorder.ts); a fee with limits must let claimRun stop it.
 *
 * Locks: the step's row in bundle_steps first, then its runs. recordSigned runs
 * in the nonce record's transaction and takes only the run's own row.
 */
import "server-only";

import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type BundleFeeMode,
  type BundleNotCountedReason,
  type BundleNotSentReason,
  type BundleRunBlock,
  type BundleRunResult,
  type BundleStepRun,
  bundleStepRuns,
  bundleSteps,
  type NewBundleStepRun,
} from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";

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

// Refs a shared row remembers. A repeat comes from the same run, so its ref is among the newest.
const COUNTED_REFS = 50;
// Rows of the step looked through for a shared row that counted this run.
const NEWEST_ROWS = 5;

// The order of the rows follows the lock, not each transaction's start.
const CLOCK = sql`clock_timestamp()`;

/** Bounds every statement left in this transaction. */
export async function boundStatements(tx: Tx): Promise<void> {
  await tx.execute(
    sql`SELECT set_config('lock_timeout', ${`${LOCK_TIMEOUT_MS}ms`}, true), set_config('statement_timeout', ${`${STATEMENT_TIMEOUT_MS}ms`}, true)`
  );
}

/** The step's row, locked until the transaction ends; added when missing. */
async function lockStep(tx: Tx, run: BundleRunKey): Promise<void> {
  const { workflowId, nodeId, organizationId, stepName } = run;
  await tx
    .insert(bundleSteps)
    .values({ workflowId, nodeId, organizationId, stepName })
    .onConflictDoUpdate({
      target: [bundleSteps.workflowId, bundleSteps.nodeId],
      set: { organizationId, stepName, updatedAt: CLOCK },
    });
}

function newestRuns(
  tx: Tx,
  run: BundleRunKey
): Promise<
  Pick<
    BundleStepRun,
    | "id"
    | "ref"
    | "result"
    | "reason"
    | "runs"
    | "countedRefs"
    | "sendMode"
    | "feeMode"
  >[]
> {
  return tx
    .select({
      id: bundleStepRuns.id,
      ref: bundleStepRuns.ref,
      result: bundleStepRuns.result,
      reason: bundleStepRuns.reason,
      runs: bundleStepRuns.runs,
      countedRefs: bundleStepRuns.countedRefs,
      sendMode: bundleStepRuns.sendMode,
      feeMode: bundleStepRuns.feeMode,
    })
    .from(bundleStepRuns)
    .where(
      and(
        eq(bundleStepRuns.workflowId, run.workflowId),
        eq(bundleStepRuns.nodeId, run.nodeId)
      )
    )
    .orderBy(desc(bundleStepRuns.lastAt))
    .limit(NEWEST_ROWS);
}

/** A repeat of a run that was counted as not sent and now sends: it leaves the shared row. */
async function leaveSharedRow(tx: Tx, run: BundleRunKey): Promise<void> {
  const shared = (await newestRuns(tx, run)).find((row) =>
    row.countedRefs.includes(run.ref)
  );
  if (!shared) {
    return;
  }
  if (shared.runs <= 1) {
    await tx.delete(bundleStepRuns).where(eq(bundleStepRuns.id, shared.id));
    return;
  }
  await tx
    .update(bundleStepRuns)
    .set({
      runs: shared.runs - 1,
      countedRefs: shared.countedRefs.filter((ref) => ref !== run.ref),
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

const noHashes = eq(bundleStepRuns.hashes, sql`'[]'::jsonb`);

/**
 * The run's row with its reserve, before anything is signed. A repeat takes its
 * own row over while that has no hashes; one that has them is left alone.
 */
export async function claimRun(
  run: BundleRunKey,
  offer: BundleOffer
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    await lockStep(tx, run);
    await leaveSharedRow(tx, run);
    const columns = offerColumns(offer);
    await tx
      .insert(bundleStepRuns)
      .values({ ...run, ...columns, firstAt: CLOCK, lastAt: CLOCK })
      .onConflictDoUpdate({
        target: bundleStepRuns.ref,
        set: { ...columns, lastAt: CLOCK, checkedAt: null },
        setWhere: noHashes,
      });
  });
}

/**
 * The signed hashes, in the transaction that records the nonce. Adds the row if
 * the claim left none; hashes the step signed earlier at this nonce are kept.
 */
export async function recordSigned(
  tx: Tx,
  run: BundleRunKey,
  offer: BundleOffer,
  signed: BundleRunBlock[]
): Promise<void> {
  const columns = offerColumns(offer);
  const hashes = signed.map((block) => block.hash.toLowerCase());
  const [own] = await tx
    .select()
    .from(bundleStepRuns)
    .where(eq(bundleStepRuns.ref, run.ref))
    .for("update");
  if (!own) {
    await tx.insert(bundleStepRuns).values({
      ...run,
      ...columns,
      hashes: [...new Set(hashes)],
      blocks: signed,
      firstAt: CLOCK,
      lastAt: CLOCK,
    });
    return;
  }
  const sentBefore = own.hashes.length > 0;
  if (
    sentBefore &&
    !(
      own.walletAddress === columns.walletAddress &&
      own.chainId === columns.chainId &&
      own.nonce === columns.nonce
    )
  ) {
    throw new Error("The bundle run is already recorded at another nonce");
  }
  const earlierCost = BigInt((sentBefore && own.highestCostWei) || 0);
  const cost = BigInt(columns.highestCostWei);
  await tx
    .update(bundleStepRuns)
    .set({
      ...columns,
      highestCostWei: (earlierCost > cost ? earlierCost : cost).toString(),
      hashes: [...new Set([...own.hashes, ...hashes])],
      blocks: signed,
      result: null,
      reason: null,
    })
    .where(eq(bundleStepRuns.id, own.id));
}

/**
 * A run that sent nothing: its claim is given back, and it joins the step's
 * newest row when that is the same reason, else starts a new shared row.
 * Counted once per ref; a run that has hashes was sent and stays as it is.
 */
export async function recordNotSent(
  run: BundleRunKey,
  reason: BundleNotSentReason
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    await lockStep(tx, run);
    await tx
      .delete(bundleStepRuns)
      .where(and(eq(bundleStepRuns.ref, run.ref), noHashes));
    const [sent] = await tx
      .select({ id: bundleStepRuns.id })
      .from(bundleStepRuns)
      .where(eq(bundleStepRuns.ref, run.ref));
    const newest = await newestRuns(tx, run);
    if (sent || newest.some((row) => row.countedRefs.includes(run.ref))) {
      return;
    }
    const [last] = newest;
    if (
      last?.ref === null &&
      last.result === "not-sent" &&
      last.reason === reason &&
      last.sendMode === run.sendMode &&
      last.feeMode === run.feeMode
    ) {
      await tx
        .update(bundleStepRuns)
        .set({
          runs: last.runs + 1,
          countedRefs: [...last.countedRefs, run.ref].slice(-COUNTED_REFS),
          executionId: run.executionId,
          stepName: run.stepName,
          lastAt: CLOCK,
        })
        .where(eq(bundleStepRuns.id, last.id));
      return;
    }
    await tx.insert(bundleStepRuns).values({
      ...run,
      ref: null,
      countedRefs: [run.ref],
      result: "not-sent",
      reason,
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
  usd: string
): Promise<void> {
  await db
    .update(bundleStepRuns)
    .set({ ethPriceUsd: usd })
    .where(
      and(eq(bundleStepRuns.ref, run.ref), isNull(bundleStepRuns.ethPriceUsd))
    );
}

/** Stores how a sent run ended. A result the landing already decided stays. */
export async function recordEnding(
  run: BundleRunKey,
  ending: BundleRunEnding
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundStatements(tx);
    await tx
      .update(bundleStepRuns)
      .set({
        sendOutcome: ending.sendOutcome,
        builders: ending.builders,
        ...(ending.publicHash && {
          publicHash: ending.publicHash.toLowerCase(),
        }),
        ...(ending.blocks && { blocks: ending.blocks }),
      })
      .where(eq(bundleStepRuns.ref, run.ref));
    await tx
      .update(bundleStepRuns)
      .set({ result: ending.result, reason: ending.reason })
      .where(
        and(
          eq(bundleStepRuns.ref, run.ref),
          or(
            isNull(bundleStepRuns.result),
            eq(bundleStepRuns.reason, "public-pending")
          )
        )
      );
  });
}
