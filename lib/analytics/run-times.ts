import "server-only";

import { and, eq, type SQL, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { projects, workflowExecutions, workflows } from "@/lib/db/schema";
import {
  lowLatencyMissedSql,
  neverStartedSql,
  runnerStartMs,
  startedExecutionMs,
  startedSql,
  startedStartupMs,
} from "@/lib/workflow/startup-times-sql";
import { analyticsCacheKey, cachedAnalytics } from "./cache";
import { bucketSkeleton, bucketSql, isCacheableRange } from "./queries";
import { type QueryRunner, withTimeLimit } from "./time-limit";
import {
  getBucketInterval,
  getPreviousPeriodStart,
  getTimeRangeWindow,
} from "./time-range";
import type {
  RunTimesMetric,
  RunTimesResponse,
  SlowestRun,
  SlowestWorkflow,
  TimeRange,
} from "./types";

const SLOWEST_WORKFLOWS = 5;
const NONE_RECORDED_TTL_MS = 60 * 1000;

type RunTimesQuery = {
  organizationId: string;
  metric: RunTimesMetric;
  range: TimeRange;
  customStart?: string;
  customEnd?: string;
  projectId?: string;
  /** Already checked by parseTimeZone. */
  timeZone: string;
};

type Period = { start: Date; end: Date };

const METRIC_SQL: Record<RunTimesMetric, SQL> = {
  startup: sql`startup_ms`,
  execution: sql`execution_ms`,
  total: sql`startup_ms + execution_ms`,
};

/** The live runs of the organization, or of one project, created in the period. */
function runsOf(
  { organizationId, projectId }: RunTimesQuery,
  { start, end }: Period
): SQL {
  return sql`${workflows.organizationId} = ${organizationId}
    ${projectId ? sql`AND ${workflows.projectId} = ${projectId}` : sql``}
    AND ${workflowExecutions.startedAt} >= ${start.toISOString()}
    AND ${workflowExecutions.startedAt} < ${end.toISOString()}
    AND ${workflowExecutions.deletedAt} IS NULL`;
}

const RUNS_FROM = sql`FROM ${workflows} JOIN ${workflowExecutions} ON ${workflowExecutions.workflowId} = ${workflows.id}`;

/** The runs a graph counts: they stored their start, have ended, and their time is known. */
function countedRuns(query: RunTimesQuery, period: Period, columns: SQL): SQL {
  const known =
    query.metric === "execution"
      ? sql``
      : sql`AND ${startedStartupMs} IS NOT NULL`;
  return sql`SELECT ${workflowExecutions.workflowId} AS workflow_id,
      ${startedStartupMs} AS startup_ms, ${startedExecutionMs} AS execution_ms, ${columns}
    ${RUNS_FROM}
    WHERE ${runsOf(query, period)} AND ${startedSql}
      AND ${workflowExecutions.status} NOT IN ('phantom', 'pending', 'running', 'unconfirmed')
      ${known}`;
}

type GroupRow = {
  bucket: string | null;
  workflow_id: string | null;
  runs: string;
  startup_ms: string | null;
  execution_ms: string | null;
  /** The metric, the creation time and the id, so the highest is the newest slowest run. */
  slowest: string | null;
  could_use: string;
  runner_ms: string | null;
  requested: string;
  used: string;
};

/** One row for each time step, one for each workflow, and one for all runs. */
function loadGroups(
  query: RunTimesQuery,
  period: Period,
  bucket: SQL,
  run: QueryRunner
): Promise<GroupRow[]> {
  const { startType, startFallbackReason } = workflowExecutions;
  const columns = sql`${bucket} AS bucket, ${workflowExecutions.id} AS id,
      ${workflowExecutions.startedAt} AS created, ${runnerStartMs} AS runner_ms,
      (${startType} = 'low-latency') AS used, ${lowLatencyMissedSql} AS missed,
      (${startType} = 'standard' AND ${startFallbackReason} IN ('not_requested', 'not_entitled')) AS could_use`;
  return run((client) =>
    client.execute<GroupRow>(sql`
      SELECT bucket, workflow_id, COUNT(*) AS runs,
             AVG(startup_ms) AS startup_ms, AVG(execution_ms) AS execution_ms,
             MAX((to_char(${METRIC_SQL[query.metric]}, 'FM000000000000000.000')
               || to_char(EXTRACT(EPOCH FROM created) * 1000000, 'FM00000000000000000000')
               || id) COLLATE "C") AS slowest,
             COUNT(*) FILTER (WHERE could_use) AS could_use,
             AVG(runner_ms) FILTER (WHERE could_use) AS runner_ms,
             COUNT(*) FILTER (WHERE used OR missed) AS requested,
             COUNT(*) FILTER (WHERE used) AS used
        FROM (${countedRuns(query, period, columns)}) AS ended
       WHERE execution_ms IS NOT NULL
       GROUP BY GROUPING SETS ((bucket), (workflow_id), ())`)
  );
}

const METRIC_LENGTH = 19;
const CREATED_LENGTH = 20;

function slowestOf(row: GroupRow | undefined): { id: string; ms: number } {
  const key = row?.slowest ?? "";
  return {
    id: key.slice(METRIC_LENGTH + CREATED_LENGTH),
    ms: Number(key.slice(0, METRIC_LENGTH)),
  };
}

function numberOrNull(value: string | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

type Averages = {
  averageMs: number | null;
  averageStartupMs: number | null;
  averageExecutionMs: number | null;
};

function averagesOf(
  metric: RunTimesMetric,
  row: Pick<GroupRow, "startup_ms" | "execution_ms"> | undefined
): Averages {
  const averageStartupMs = numberOrNull(row?.startup_ms);
  const averageExecutionMs = numberOrNull(row?.execution_ms);
  const total =
    averageStartupMs === null || averageExecutionMs === null
      ? null
      : averageStartupMs + averageExecutionMs;
  return {
    averageMs: {
      startup: averageStartupMs,
      execution: averageExecutionMs,
      total,
    }[metric],
    averageStartupMs,
    averageExecutionMs,
  };
}

/** The averages of a period per workflow, and under null of all runs. */
async function loadPreviousAverages(
  query: RunTimesQuery,
  period: Period,
  run: QueryRunner
): Promise<Map<string | null, Averages>> {
  const rows = await run((client) =>
    client.execute<
      Pick<GroupRow, "workflow_id" | "startup_ms" | "execution_ms">
    >(sql`
      SELECT workflow_id, AVG(startup_ms) AS startup_ms, AVG(execution_ms) AS execution_ms
        FROM (${countedRuns(query, period, sql`${workflowExecutions.startedAt}`)}) AS ended
       WHERE execution_ms IS NOT NULL
       GROUP BY GROUPING SETS ((workflow_id), ())`)
  );
  return new Map(
    rows.map((row) => [row.workflow_id, averagesOf(query.metric, row)])
  );
}

type RunDetails = Omit<SlowestRun, "ms">;

async function loadRunDetails(
  ids: string[],
  run: QueryRunner
): Promise<Map<string, RunDetails>> {
  if (ids.length === 0) {
    return new Map();
  }
  const { startedAt, sourceAt, executionStartedAt } = workflowExecutions;
  const rows = await run((client) =>
    client
      .select({
        executionId: workflowExecutions.id,
        workflowId: workflows.id,
        workflowName: workflows.name,
        startedAt,
        sourceAt,
        executionStartedAt,
      })
      .from(workflowExecutions)
      .innerJoin(
        workflows,
        sql`${workflows.id} = ${workflowExecutions.workflowId}`
      )
      .where(
        sql`${workflowExecutions.id} IN (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `
        )})`
      )
  );
  return new Map(
    rows.map((row) => [
      row.executionId,
      {
        executionId: row.executionId,
        workflowId: row.workflowId,
        workflowName: row.workflowName,
        createdAt: row.startedAt.toISOString(),
        sourceAt: row.sourceAt?.toISOString() ?? null,
        executionStartedAt: (
          row.executionStartedAt ?? row.startedAt
        ).toISOString(),
      },
    ])
  );
}

/** A found time never changes; "none yet" is asked again after a minute. */
const recordedSinceCache = new Map<
  string,
  { since: Date | null; until: number }
>();

/** The organization's first run that stored its start. */
async function loadRecordedSince(
  organizationId: string,
  run: QueryRunner
): Promise<Date | null> {
  const cached = recordedSinceCache.get(organizationId);
  if (cached && performance.now() < cached.until) {
    return cached.since;
  }
  const rows = await run((client) =>
    client.execute<{ since: string | null }>(sql`
      SELECT MIN(first_run.started_at) AT TIME ZONE 'UTC' AS since
        FROM ${workflows}
       CROSS JOIN LATERAL (
         SELECT ${workflowExecutions.startedAt} AS started_at
           FROM ${workflowExecutions}
          WHERE ${workflowExecutions.workflowId} = ${workflows.id}
            AND ${workflowExecutions.deletedAt} IS NULL AND ${startedSql}
          ORDER BY ${workflowExecutions.startedAt} LIMIT 1
       ) AS first_run
       WHERE ${workflows.organizationId} = ${organizationId}`)
  );
  const since = rows[0]?.since ? new Date(rows[0].since) : null;
  recordedSinceCache.set(organizationId, {
    since,
    until: since
      ? Number.POSITIVE_INFINITY
      : performance.now() + NONE_RECORDED_TTL_MS,
  });
  return since;
}

async function countNeverStarted(
  query: RunTimesQuery,
  period: Period,
  recordedSince: Date | null,
  run: QueryRunner
): Promise<number> {
  if (!recordedSince) {
    return 0;
  }
  const start = recordedSince > period.start ? recordedSince : period.start;
  const rows = await run((client) =>
    client.execute<{ value: string }>(
      sql`SELECT COUNT(*) AS value ${RUNS_FROM}
          WHERE ${runsOf(query, { start, end: period.end })} AND ${neverStartedSql}`
    )
  );
  return Number(rows[0]?.value) || 0;
}

/** The five workflows with the highest average; of equal ones, the one with more runs. */
function slowestWorkflowRows(
  query: RunTimesQuery,
  groups: GroupRow[]
): GroupRow[] {
  const average = (row: GroupRow) =>
    averagesOf(query.metric, row).averageMs ?? 0;
  return groups
    .filter((row) => row.workflow_id !== null)
    .sort((a, b) => average(b) - average(a) || Number(b.runs) - Number(a.runs))
    .slice(0, SLOWEST_WORKFLOWS);
}

async function computeRunTimes(
  query: RunTimesQuery,
  run: QueryRunner
): Promise<RunTimesResponse> {
  const { metric, range, customStart, customEnd, timeZone } = query;
  const period = getTimeRangeWindow(range, customStart, customEnd);
  const previous = getPreviousPeriodStart(range, customStart, customEnd);
  const { intervalMs, sqlInterval } = getBucketInterval(
    period.end.getTime() - period.start.getTime()
  );
  const recordedSince = await loadRecordedSince(query.organizationId, run);
  const groups = await loadGroups(
    query,
    period,
    bucketSql(sqlInterval, timeZone)(workflowExecutions.startedAt),
    run
  );
  const previousAverages =
    recordedSince && recordedSince <= previous.start
      ? await loadPreviousAverages(query, previous, run)
      : new Map<string | null, Averages>();
  const skeleton = await bucketSkeleton(
    period.start,
    period.end,
    intervalMs,
    sqlInterval,
    timeZone,
    run
  );

  const all = groups.find((row) => !(row.bucket || row.workflow_id));
  const byBucket = new Map(
    groups.flatMap((row) =>
      row.bucket ? [[new Date(row.bucket).toISOString(), row] as const] : []
    )
  );
  const workflowRows = slowestWorkflowRows(query, groups);
  const details = await loadRunDetails(
    [
      ...new Set(
        [all, ...byBucket.values(), ...workflowRows]
          .map((row) => slowestOf(row).id)
          .filter((id) => id !== "")
      ),
    ],
    run
  );
  const slowestRunOf = (row: GroupRow | undefined): SlowestRun | null => {
    const { id, ms } = slowestOf(row);
    const found = details.get(id);
    return found ? { ...found, ms } : null;
  };
  const timestamps =
    skeleton.length > 0 ? skeleton : [...byBucket.keys()].sort();

  return {
    metric,
    recordedSince: recordedSince?.toISOString() ?? null,
    runCount: Number(all?.runs ?? 0),
    ...averagesOf(metric, all),
    previousAverageMs: previousAverages.get(null)?.averageMs ?? null,
    slowestRun: slowestRunOf(all),
    intervalMs,
    buckets: timestamps.map((timestamp) => {
      const row = byBucket.get(timestamp);
      const { averageStartupMs, averageExecutionMs } = averagesOf(metric, row);
      return {
        timestamp,
        runCount: Number(row?.runs ?? 0),
        averageStartupMs,
        averageExecutionMs,
        slowestRun: slowestRunOf(row),
      };
    }),
    slowestWorkflows: workflowRows.flatMap((row): SlowestWorkflow[] => {
      const slowestRun = slowestRunOf(row);
      const now = averagesOf(metric, row);
      const before = previousAverages.get(row.workflow_id);
      return slowestRun
        ? [
            {
              workflowId: slowestRun.workflowId,
              workflowName: slowestRun.workflowName,
              runCount: Number(row.runs),
              averageMs: now.averageMs ?? 0,
              averageStartupMs: now.averageStartupMs,
              averageExecutionMs: now.averageExecutionMs ?? 0,
              previousAverageMs: before?.averageMs ?? null,
              previousAverageStartupMs: before?.averageStartupMs ?? null,
              previousAverageExecutionMs: before?.averageExecutionMs ?? null,
              slowestRun,
              lowLatencyRequestedCount: Number(row.requested),
              lowLatencyUsedCount: Number(row.used),
            },
          ]
        : [];
    }),
    ...(metric === "startup"
      ? {
          couldUseLowLatency: {
            runCount: Number(all?.could_use ?? 0),
            averageRunnerStartMs: numberOrNull(all?.runner_ms),
          },
          neverStartedCount: await countNeverStarted(
            query,
            period,
            recordedSince,
            run
          ),
          lowLatencyRequestedCount: Number(all?.requested ?? 0),
          lowLatencyUsedCount: Number(all?.used ?? 0),
        }
      : {}),
  };
}

const running = new Map<string, Promise<RunTimesResponse>>();

async function isOwnProject(
  organizationId: string,
  projectId: string
): Promise<boolean> {
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.organizationId, organizationId)
      )
    );
  return rows.length > 0;
}

/**
 * The run-times graphs. Identical requests at the same moment share one
 * calculation; only preset ranges stay cached.
 */
export async function getRunTimes(
  query: RunTimesQuery
): Promise<RunTimesResponse> {
  const { organizationId, metric, range, projectId, timeZone } = query;
  const { customStart, customEnd } = query;
  const key = analyticsCacheKey("run-times", [
    organizationId,
    metric,
    range,
    projectId,
    // Zone names ignore case, so each spelling must not fill its own entry.
    timeZone.toLowerCase(),
    customStart,
    customEnd,
  ]);
  const compute = (): Promise<RunTimesResponse> => {
    const same = running.get(key);
    if (same) {
      return same;
    }
    const started = withTimeLimit("Run times", (run) =>
      computeRunTimes(query, run)
    ).finally(() => running.delete(key));
    running.set(key, started);
    return started;
  };
  // An id that is not the organization's own finds no runs, and must not fill the cache.
  const cacheable =
    isCacheableRange(range, customStart, customEnd) &&
    (!projectId || (await isOwnProject(organizationId, projectId)));
  return cacheable ? cachedAnalytics(key, compute) : compute();
}

/** Test-only: the next request looks the first recorded run up again. */
export function __resetRecordedSinceForTest(): void {
  recordedSinceCache.clear();
}
