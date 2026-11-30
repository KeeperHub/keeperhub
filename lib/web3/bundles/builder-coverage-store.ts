import "server-only";

import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { builderCoverage } from "@/lib/db/schema";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@/lib/utils/duration";
import {
  type AlertState,
  type AlertTransition,
  type CoverageState,
  type CoverageSummary,
  nextAlertState,
  type RunState,
} from "@/lib/web3/bundles/builder-coverage";

/** After an ok run a chain is measured again only this long later: a daily job. */
const MIN_RUN_INTERVAL_MS = 20 * HOUR_MS;
/** A run still "running" this long after its claim crashed; a run takes under 5 minutes. */
export const RUN_STALE_MS = 30 * MINUTE_MS;
/** Shares older than this read "may be out of date" in the editor, and alert here. */
export const STALE_MEASUREMENT_MS = 2 * DAY_MS;
/** A chain's stale-shares alert repeats at most this often; its own constant, not the run interval. */
export const STALE_ALERT_GAP_MS = 20 * HOUR_MS;

// The advisory lock's first key, for this job only; the second is the chain id.
const LOCK_NAMESPACE = 1_650_685_489;

type AlertRow = {
  runState: string | null;
  coverageState: string;
  lowRuns: number;
};

function alertStateOf(row: AlertRow | undefined): AlertState | undefined {
  return (
    row && {
      runState: (row.runState as RunState | null) ?? null,
      coverageState: row.coverageState as CoverageState,
      lowRuns: row.lowRuns,
    }
  );
}

type StateColumns = {
  runState: RunState | null;
  coverageState: CoverageState;
  lowRuns: number;
  stateChangedAt?: Date;
};

function stateColumns(
  previous: AlertState | undefined,
  next: AlertState,
  now: Date
): StateColumns {
  const changed =
    previous?.runState !== next.runState ||
    previous?.coverageState !== next.coverageState;
  return {
    runState: next.runState,
    coverageState: next.coverageState,
    lowRuns: next.lowRuns,
    ...(changed ? { stateChangedAt: now } : {}),
  };
}

/** Whether a new run may start: none running (single flight) and no ok run today. */
export function claimable(
  row: { lastStatus: string; lastRunAt: Date },
  now: Date
): boolean {
  const age = now.getTime() - row.lastRunAt.getTime();
  if (row.lastStatus === "running") {
    return age >= RUN_STALE_MS;
  }
  return row.lastStatus !== "ok" || age >= MIN_RUN_INTERVAL_MS;
}

/** A run that was claimed but never finished, recorded as failed by the next claim. */
type CrashedRun = { error: string; transition: AlertTransition };

type BuilderCoverageClaim =
  | { claimed: false }
  | { claimed: true; crashed?: CrashedRun };

/**
 * Claims a run for a chain; not when another run holds the lock, one is running (claimed
 * under 30 min ago), or an ok run started under 20 h ago. After a failed run a retry may
 * run at once. A run still "running" after 30 min is recorded as failed first (its error
 * stored); otherwise last_error is left as it was.
 */
export async function claimBuilderCoverageRun(
  chainId: number,
  now: Date
): Promise<BuilderCoverageClaim> {
  return await db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ locked: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(${LOCK_NAMESPACE}::int4, ${chainId}::int4) AS locked`
    );
    if (!lock?.locked) {
      return { claimed: false };
    }
    const [row] = await tx
      .select({
        lastRunAt: builderCoverage.lastRunAt,
        lastStatus: builderCoverage.lastStatus,
        runState: builderCoverage.runState,
        coverageState: builderCoverage.coverageState,
        lowRuns: builderCoverage.lowRuns,
      })
      .from(builderCoverage)
      .where(eq(builderCoverage.chainId, chainId))
      .for("update");
    if (row && !claimable(row, now)) {
      return { claimed: false };
    }
    let crashed: CrashedRun | undefined;
    let crashState: (StateColumns & { lastError: string }) | undefined;
    if (row?.lastStatus === "running") {
      const previous = alertStateOf(row);
      const transition = nextAlertState(previous, undefined);
      crashed = {
        error: `the run started at ${row.lastRunAt.toISOString()} never finished`,
        transition,
      };
      crashState = {
        ...stateColumns(previous, transition.next, now),
        lastError: crashed.error,
      };
    }
    await tx
      .insert(builderCoverage)
      .values({
        chainId,
        lastRunAt: now,
        lastStatus: "running",
        firstRunAt: now,
      })
      .onConflictDoUpdate({
        target: builderCoverage.chainId,
        set: {
          lastRunAt: now,
          lastStatus: "running",
          ...crashState,
        },
      });
    return crashed ? { claimed: true, crashed } : { claimed: true };
  });
}

/** Shares out of date: measuredAt null means never measured since firstRunAt. */
export type StaleAlert = { measuredAt: Date | null; firstRunAt: Date };

/**
 * The stale-shares alert a failed run sends: the newest good measurement, or the first
 * claim when there is none, over 2 days old, and no such alert in the last 20 h.
 */
export function staleAlert(
  row: {
    measuredAt: Date | null;
    firstRunAt: Date;
    staleAlertedAt: Date | null;
  },
  now: Date
): StaleAlert | undefined {
  const since = row.measuredAt ?? row.firstRunAt;
  if (now.getTime() - since.getTime() <= STALE_MEASUREMENT_MS) {
    return;
  }
  if (
    row.staleAlertedAt &&
    now.getTime() - row.staleAlertedAt.getTime() < STALE_ALERT_GAP_MS
  ) {
    return;
  }
  return { measuredAt: row.measuredAt, firstRunAt: row.firstRunAt };
}

/** The stale-shares alert to send now, if any, recorded so the next one waits a day. */
export async function takeStaleAlert(
  chainId: number,
  now: Date
): Promise<StaleAlert | undefined> {
  return await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        measuredAt: builderCoverage.measuredAt,
        firstRunAt: builderCoverage.firstRunAt,
        staleAlertedAt: builderCoverage.staleAlertedAt,
      })
      .from(builderCoverage)
      .where(eq(builderCoverage.chainId, chainId))
      .for("update");
    const alert = row && staleAlert(row, now);
    if (alert) {
      await tx
        .update(builderCoverage)
        .set({ staleAlertedAt: now })
        .where(eq(builderCoverage.chainId, chainId));
    }
    return alert;
  });
}

export type BuilderCoverageOutcome =
  | {
      status: "ok";
      fromBlock: number;
      toBlock: number;
      summary: CoverageSummary;
    }
  | { status: "failed"; error: string };

/**
 * Stores a run, called only after its claim; one transaction with the row locked,
 * so each alert state change is returned to exactly one caller.
 */
export async function finishBuilderCoverageRun(
  chainId: number,
  outcome: BuilderCoverageOutcome,
  now: Date
): Promise<AlertTransition> {
  return await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        runState: builderCoverage.runState,
        coverageState: builderCoverage.coverageState,
        lowRuns: builderCoverage.lowRuns,
      })
      .from(builderCoverage)
      .where(eq(builderCoverage.chainId, chainId))
      .for("update");
    const previous = alertStateOf(row);
    const transition = nextAlertState(
      previous,
      outcome.status === "ok" ? outcome.summary : undefined
    );
    const state = {
      lastStatus: outcome.status,
      ...stateColumns(previous, transition.next, now),
    };
    const result =
      outcome.status === "ok"
        ? {
            ...state,
            lastError: null,
            measuredAt: now,
            fromBlock: outcome.fromBlock,
            toBlock: outcome.toBlock,
            blocksRead: outcome.summary.blocksRead,
            shares: outcome.summary.shares,
            coverage: outcome.summary.coverage,
            unattributed: outcome.summary.unattributed,
            tagOnly: outcome.summary.tagOnly,
            topUnattributed: outcome.summary.topUnattributed,
          }
        : { ...state, lastError: outcome.error };
    await tx
      .insert(builderCoverage)
      .values({ chainId, lastRunAt: now, firstRunAt: now, ...result })
      .onConflictDoUpdate({ target: builderCoverage.chainId, set: result });
    return transition;
  });
}
