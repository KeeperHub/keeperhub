import "server-only";

import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { builderCoverage } from "@/lib/db/schema";
import { HOUR_MS } from "@/lib/utils/duration";
import {
  type AlertState,
  type AlertTransition,
  type CoverageState,
  type CoverageSummary,
  nextAlertState,
  type RunState,
} from "@/lib/web3/bundles/builder-coverage";

/** A chain is measured at most once in this long; a daily job, so retries never double up. */
const MIN_RUN_INTERVAL_MS = 20 * HOUR_MS;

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

/** A run that was claimed but never finished, recorded as failed by the next claim. */
type CrashedRun = { error: string; transition: AlertTransition };

type BuilderCoverageClaim =
  | { claimed: false }
  | { claimed: true; crashed?: CrashedRun };

/**
 * Claims today's run for a chain; not when another run holds the lock or one started
 * under 20 h ago. A previous run still "running" is recorded as failed first (its error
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
    if (row && now.getTime() - row.lastRunAt.getTime() < MIN_RUN_INTERVAL_MS) {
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
      .values({ chainId, lastRunAt: now, lastStatus: "running" })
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
      .values({ chainId, lastRunAt: now, ...result })
      .onConflictDoUpdate({ target: builderCoverage.chainId, set: result });
    return transition;
  });
}
