import "server-only";

import { type SQL, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { daysBefore } from "@/lib/retention/config";

/** Longest a bundle run's row is kept, whatever the plan keeps step logs for. */
const MAX_BUNDLE_RUN_DAYS = 90;
/** Races of a step that stay at any age, so its results are never empty. */
const KEPT_RACES = 20;
// Organizations in one statement, which takes a parameter for each.
const ORGANIZATIONS_AT_ONCE = 1000;
// A step taken out and put back within a day of being found gone keeps what it learned.
const STEP_GRACE_DAYS = 1;

const stepExists = sql`EXISTS (
  SELECT 1 FROM workflows AS workflow
  WHERE workflow.id = step.workflow_id
    AND workflow.deleted_at IS NULL
    AND workflow.nodes @> jsonb_build_array(jsonb_build_object('id', step.node_id)))`;

/** Notes when a step was first found gone, and takes the note back when it is there again. */
async function markGoneSteps(now: Date): Promise<void> {
  await db.execute(sql`
    UPDATE bundle_steps AS step
    SET gone_since = CASE WHEN step.gone_since IS NULL THEN ${now.toISOString()}::timestamptz END
    WHERE (step.gone_since IS NULL) <> ${stepExists}`);
}

// Steps gone for the grace, once none of their offers can still land.
const goneSteps = (now: Date): SQL => sql`
  FROM bundle_steps AS step
  WHERE step.gone_since <= ${daysBefore(now, STEP_GRACE_DAYS).toISOString()}::timestamptz
    AND NOT ${stepExists}
    AND NOT EXISTS (
      SELECT 1 FROM bundle_step_runs AS run
      WHERE run.workflow_id = step.workflow_id
        AND run.node_id = step.node_id
        AND run.reserve_open)`;

const pastWindow = (cutoff: Date): SQL => sql`
    run.last_at < ${cutoff.toISOString()}::timestamptz
    AND (run.settled_at IS NULL OR run.settled_at < ${cutoff.toISOString()}::timestamptz)
    AND (run.paid_at IS NULL OR run.paid_at < ${cutoff.toISOString()}::timestamptz)
    AND NOT run.reserve_open`;

// Runs past their window: never one that can still cost money, nor the newest races of a step that exists.
const agedRuns = (organizationIds: string[], cutoff: Date): SQL => sql`
  FROM bundle_step_runs AS run
  WHERE run.organization_id IN ${organizationIds}
    AND ${pastWindow(cutoff)}
    AND (
      run.result IS NULL
      OR run.result NOT IN ('won', 'lost')
      OR NOT EXISTS (
        SELECT 1 FROM bundle_steps AS step
        WHERE step.workflow_id = run.workflow_id AND step.node_id = run.node_id)
      OR (
        SELECT count(*) FROM (
          SELECT 1 FROM bundle_step_runs AS newer
          WHERE newer.workflow_id = run.workflow_id
            AND newer.node_id = run.node_id
            AND newer.result IN ('won', 'lost')
            AND (newer.last_at, newer.id) > (run.last_at, run.id)
          LIMIT ${KEPT_RACES}) AS newest
      ) >= ${KEPT_RACES})`;

async function countOf(rows: SQL): Promise<number> {
  const [row] = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n ${rows}`
  );
  return row?.n ?? 0;
}

async function purgeGoneSteps(now: Date): Promise<number> {
  await markGoneSteps(now);
  const gone = await db.execute(sql`
    DELETE FROM bundle_steps WHERE (workflow_id, node_id) IN (
      SELECT step.workflow_id, step.node_id ${goneSteps(now)}
    ) AND gone_since IS NOT NULL
    RETURNING 1`);
  return gone.length;
}

/**
 * Delete bundle runs as old as their organization's step-log window (at most 90
 * days), and the rows of steps that no longer exist. Runs go in batches, each its
 * own statement, so no lock is held for long. Organizations in `deferred` wait.
 * Runs with the rollout off too: rows written before still have to age out.
 */
export async function purgeBundleRuns(options: {
  windows: ReadonlyMap<string, number>;
  deferred: ReadonlySet<string>;
  now: Date;
  batchSize: number;
  dryRun: boolean;
  isExhausted: () => boolean;
}): Promise<{ rows: number; budgetExhausted: boolean }> {
  const { now, batchSize, dryRun, isExhausted } = options;
  if (isExhausted()) {
    return { rows: 0, budgetExhausted: true };
  }
  const byDays = new Map<number, string[]>();
  for (const [organizationId, window] of options.windows) {
    if (options.deferred.has(organizationId)) {
      continue;
    }
    const days = Math.min(window, MAX_BUNDLE_RUN_DAYS);
    const ids = byDays.get(days) ?? [];
    ids.push(organizationId);
    byDays.set(days, ids);
  }
  let rows = 0;
  let stepsError: unknown;
  // First, so the races of a step that is gone age out like any other run.
  try {
    rows = dryRun ? await countOf(goneSteps(now)) : await purgeGoneSteps(now);
  } catch (error) {
    stepsError = error ?? new Error("gone steps failed");
  }
  const groups = [...byDays].flatMap(([days, ids]) =>
    Array.from(
      { length: Math.ceil(ids.length / ORGANIZATIONS_AT_ONCE) },
      (_, at) => ({
        days,
        organizationIds: ids.slice(
          at * ORGANIZATIONS_AT_ONCE,
          (at + 1) * ORGANIZATIONS_AT_ONCE
        ),
      })
    )
  );
  for (const { days, organizationIds } of groups) {
    const cutoff = daysBefore(now, days);
    const aged = agedRuns(organizationIds, cutoff);
    if (dryRun) {
      rows += await countOf(aged);
      continue;
    }
    for (;;) {
      if (isExhausted()) {
        if (stepsError) {
          throw stepsError;
        }
        return { rows, budgetExhausted: true };
      }
      // The window is checked again on the locked row: a run may have joined it meanwhile.
      const deleted = await db.execute(sql`
        DELETE FROM bundle_step_runs AS run
        WHERE ${pastWindow(cutoff)}
          AND run.id IN (SELECT run.id ${aged} LIMIT ${batchSize})
        RETURNING 1`);
      rows += deleted.length;
      if (deleted.length < batchSize) {
        break;
      }
    }
  }
  // Reported only now: it must not keep the old runs.
  if (stepsError) {
    throw stepsError;
  }
  return { rows, budgetExhausted: false };
}
