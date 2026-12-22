import "server-only";

import { and, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { workflowExecutions } from "@/lib/db/schema";
import {
  type BundleMiss,
  type BundleRun,
  pendingTransactions,
} from "@/lib/db/schema-extensions";
import {
  type BundleStepKey,
  bundleEntryStep,
  sameBundleStep,
} from "@/lib/web3/send-mode";
import {
  BUNDLE_WINDOW_MARGIN_BLOCKS,
  LATE_BUNDLE_CHECK_MS,
  livePublicCopy,
  MAX_BUNDLE_WINDOW_MS,
} from "./bundle-history";

type InFlightRow = {
  executionId: string;
  walletAddress: string;
  nonce: number;
  txHash: string;
  lastTargetBlock: number | null;
  bundleRuns: BundleRun[];
  submittedAt: Date | null;
};

/** The step sending now: its run, and the node, For Each iteration and loop-back pass in it. */
type BundleStep = BundleStepKey;

/** Another run's bundle may land (skip), or this very step sent one already (a replay). */
export type InFlight =
  | { kind: "none" }
  // Behind a public copy: no last block, its hash instead.
  | { kind: "other"; untilBlock: number }
  | { kind: "other"; publicHash: string }
  // landedHash: mined with it; missed: the step decided the miss; publicHash: a public copy went out; else it may still land.
  | {
      kind: "replay";
      nonce: number;
      landedHash?: string;
      missed?: BundleMiss;
      publicHash?: string;
    };

function isStep(run: BundleRun | undefined, step: BundleStep): boolean {
  const recorded = run && bundleEntryStep(run);
  return recorded !== undefined && sameBundleStep(recorded, step);
}

// Pod clocks differ: a row recorded by this run is never this much older than its start.
const CLOCK_SLACK_MS = 60_000;

/** When the run started, less the clock slack; undefined (no floor) when unknown. */
async function runStartFloor(executionId: string): Promise<Date | undefined> {
  const [run] = await db
    .select({ startedAt: workflowExecutions.startedAt })
    .from(workflowExecutions)
    .where(eq(workflowExecutions.id, executionId));
  return run ? new Date(run.startedAt.getTime() - CLOCK_SLACK_MS) : undefined;
}

/**
 * This step's own bundle, at any age: a confirmed row mined with one of its
 * hashes, the row's current send while pending, missed or dropped, or an entry
 * of this step on a row another send took over. A replay
 * (a crash, a retry) never signs again while its bundle may still land (the
 * sweep settles it); a dropped row's unused nonce goes to the next send.
 */
export async function replayOf(options: {
  walletAddress: string;
  chainId: number;
  step: BundleStep;
}): Promise<InFlight | undefined> {
  const floor = await runStartFloor(options.step.executionId);
  const rows = await db
    .select({
      status: pendingTransactions.status,
      nonce: pendingTransactions.nonce,
      txHash: pendingTransactions.txHash,
      executionId: pendingTransactions.executionId,
      lastTargetBlock: pendingTransactions.lastTargetBlock,
      bundleRuns: pendingTransactions.bundleRuns,
    })
    .from(pendingTransactions)
    .where(
      and(
        eq(pendingTransactions.walletAddress, options.walletAddress),
        eq(pendingTransactions.chainId, options.chainId),
        inArray(pendingTransactions.status, [
          "pending",
          "confirmed",
          "dropped",
        ]),
        ne(pendingTransactions.bundleRuns, sql`'[]'::jsonb`),
        sql`${pendingTransactions.bundleRuns} @> ${JSON.stringify([{ executionId: options.step.executionId }])}::jsonb`,
        floor ? gt(pendingTransactions.submittedAt, floor) : undefined
      )
    );
  // A landing outranks a dropped row of the same step.
  rows.sort(
    (a, b) =>
      Number(b.status === "confirmed") - Number(a.status === "confirmed")
  );
  for (const row of rows) {
    if (row.status === "confirmed") {
      // Two runs signing the same call share a hash: any entry of this step counts.
      const mine = row.bundleRuns.some(
        (run) => run.hashes.includes(row.txHash) && isStep(run, options.step)
      );
      if (mine) {
        return { kind: "replay", nonce: row.nonce, landedHash: row.txHash };
      }
      continue;
    }
    const current = row.bundleRuns.at(-1);
    const isCurrentSend =
      row.lastTargetBlock !== null &&
      current?.executionId === row.executionId &&
      isStep(current, options.step);
    if (!isCurrentSend) {
      // Another send took the row over: this step's entry still answers its replay (its miss, or its copy).
      const entry = row.bundleRuns.findLast((run) => isStep(run, options.step));
      if (entry?.missed) {
        return { kind: "replay", nonce: row.nonce, missed: entry.missed };
      }
      if (entry?.public && entry.public.accepted !== false) {
        return {
          kind: "replay",
          nonce: row.nonce,
          publicHash: entry.public.hash,
        };
      }
      if (entry) {
        return { kind: "replay", nonce: row.nonce };
      }
      continue;
    }
    const copy = livePublicCopy(row);
    if (row.status === "pending") {
      return {
        kind: "replay",
        nonce: row.nonce,
        ...(copy && { publicHash: copy.hash }),
      };
    }
    if (current?.missed) {
      return { kind: "replay", nonce: row.nonce, missed: current.missed };
    }
    // A dropped row whose copy went public: that copy may still be mined.
    if (copy) {
      return { kind: "replay", nonce: row.nonce, publicHash: copy.hash };
    }
    // Dropped without a decided miss: it may have landed (not-checked; the sweep settles it).
    return { kind: "replay", nonce: row.nonce };
  }
  return;
}

/**
 * Whether this step already sent a bundle (a replay), else whether an earlier
 * bundle of this workflow on this chain may still land: a pending row of
 * another run whose window is open by the nonce manager's rule (latest within
 * BUNDLE_WINDOW_MARGIN_BLOCKS of its last target), or whose public copy is not
 * mined yet (the wallet's mined count not past its nonce), for up to a day.
 * An unreadable read counts as in flight, so a second bundle is never signed blind.
 */
export async function bundleInFlight(options: {
  workflowId: string;
  chainId: number;
  walletAddress: string;
  step: BundleStep;
  readLatestBlock: () => Promise<number>;
  // A wallet's mined transaction count, read once per wallet with a public copy row.
  readMinedCount?: (walletAddress: string) => Promise<number>;
}): Promise<InFlight> {
  const replay = await replayOf({
    walletAddress: options.walletAddress.toLowerCase(),
    chainId: options.chainId,
    step: options.step,
  });
  if (replay) {
    return replay;
  }
  const now = Date.now();
  const rows: InFlightRow[] = await db
    .select({
      executionId: pendingTransactions.executionId,
      walletAddress: pendingTransactions.walletAddress,
      nonce: pendingTransactions.nonce,
      txHash: pendingTransactions.txHash,
      lastTargetBlock: pendingTransactions.lastTargetBlock,
      bundleRuns: pendingTransactions.bundleRuns,
      submittedAt: pendingTransactions.submittedAt,
    })
    .from(pendingTransactions)
    .where(
      and(
        eq(pendingTransactions.workflowId, options.workflowId),
        eq(pendingTransactions.chainId, options.chainId),
        eq(pendingTransactions.status, "pending"),
        isNotNull(pendingTransactions.lastTargetBlock),
        gt(
          pendingTransactions.submittedAt,
          new Date(now - LATE_BUNDLE_CHECK_MS)
        )
      )
    );
  // Another step of the same run waits for its own bundle under the lock instead.
  const others = rows.filter(
    (row) => row.executionId !== options.step.executionId
  );
  const publicHash = await publicCopyBlocking(others, options.readMinedCount);
  if (publicHash) {
    return { kind: "other", publicHash };
  }
  const blocking = others.filter(
    (row) =>
      !livePublicCopy(row) &&
      (row.submittedAt?.getTime() ?? 0) > now - MAX_BUNDLE_WINDOW_MS
  );
  if (blocking.length === 0) {
    return { kind: "none" };
  }
  let latest: number | undefined;
  try {
    latest = await options.readLatestBlock();
  } catch {
    // Unreadable: every blocking row counts as open.
  }
  const open = blocking.filter(
    (row) =>
      latest === undefined ||
      latest <= (row.lastTargetBlock ?? 0) + BUNDLE_WINDOW_MARGIN_BLOCKS
  );
  if (open.length === 0) {
    return { kind: "none" };
  }
  return {
    kind: "other",
    untilBlock:
      Math.max(...open.map((row) => row.lastTargetBlock ?? 0)) +
      BUNDLE_WINDOW_MARGIN_BLOCKS,
  };
}

/**
 * The hash of a public copy whose nonce its wallet has not mined yet, reading
 * each wallet's count once (a run may send from its fallback). Unreadable blocks.
 */
async function publicCopyBlocking(
  rows: readonly InFlightRow[],
  readMinedCount: ((walletAddress: string) => Promise<number>) | undefined
): Promise<string | undefined> {
  const copies = rows.flatMap((row) => {
    const copy = livePublicCopy(row);
    return copy
      ? [
          {
            nonce: row.nonce,
            hash: copy.hash,
            wallet: row.walletAddress.toLowerCase(),
          },
        ]
      : [];
  });
  const mined = new Map<string, number | undefined>();
  for (const wallet of new Set(copies.map((copy) => copy.wallet))) {
    try {
      mined.set(wallet, await readMinedCount?.(wallet));
    } catch {
      // Unreadable: every copy of this wallet counts as in flight.
      mined.set(wallet, undefined);
    }
  }
  // A mined nonce is not in flight: the next session confirms its row.
  return copies.find((copy) => {
    const count = mined.get(copy.wallet);
    return count === undefined || copy.nonce >= count;
  })?.hash;
}
