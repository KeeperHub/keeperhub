import "server-only";

import {
  type AnyColumn,
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  type SQL,
  sql,
} from "drizzle-orm";
import { db } from "@/lib/db";
import { logInputField, logOutputWei } from "@/lib/db/execution-log-fields";
import type { TransactionHashEntry } from "@/lib/db/schema";
import {
  workflowExecutionLogs,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import {
  directExecutions,
  gasCreditUsage,
  organizationSpendCaps,
} from "@/lib/db/schema-extensions";
import { ERROR_STATUSES } from "@/lib/errors/execution-status";
import {
  getDefaultDailySolanaValueCapLamports,
  getDefaultDailyValueCapWei,
} from "@/lib/execute/spend-cap-defaults";
import {
  sumOrgSolanaValueTodayLamports,
  sumOrgValueTodayWei,
} from "@/lib/execute/value-ledger";
import { getRetentionConfig } from "@/lib/retention/config";
import { getOrgLogRetentionCutoff } from "@/lib/retention/progress";
import { rpcConfigNamesOf } from "@/lib/rpc/engine/org/config-names";
import { RpcOrigin } from "@/lib/rpc/engine/types";
import { redactAllUrls, redactSecretUrls } from "@/lib/rpc/scrub-rpc-urls";
import { skipReasonOf } from "@/lib/workflow/executor/run-outcome-keys";
import { loadWaitingRunInfo } from "@/lib/workflow/executor/waiting-runs";
import { canRunAtOnce } from "@/lib/workflow/nodes/for-each/iteration-grouping";
import { skippedRefusalsSql } from "@/lib/workflow/refused-runs";
import { blockRunInputSql } from "@/lib/workflow/run-times";
import { executionLogNotDeleted } from "@/lib/workflow/soft-delete";
import { readStartType } from "@/lib/workflow/start-type";
import {
  blockTriggerOf,
  directRunTimes,
  runTimesOf,
} from "@/lib/workflow/startup-times";
import { executionMsSql } from "@/lib/workflow/startup-times-sql";
import { attachAlertsSent } from "./alert-sent";
import { analyticsCacheKey, cachedAnalytics } from "./cache";
import { FAILURE_KINDS, failureKindOf } from "./failure-kinds";
import { failureKindSql, failureStatusSql } from "./failure-kinds-sql";
import { likePattern } from "./like-pattern";
import { namedRpcEndpoints, rpcStepConfigIds } from "./rpc-usage-shape";
import { hasStartupFilter, MAX_RUN_LIMIT, startupMaxPage } from "./runs-query";
import { startupFilterArms, startupLatencyRows } from "./startup-filter";
import { type QueryRunner, untimed, withTimeLimit } from "./time-limit";
import type { BucketSqlInterval } from "./time-range";
import {
  getBucketInterval,
  getPreviousPeriodStart,
  getTimeRangeEnd,
  getTimeRangeStart,
  getTimeRangeWindow,
} from "./time-range";
import type {
  AnalyticsSummary,
  FacetDimension,
  GasSpend,
  NetworkBreakdown,
  NormalizedStatus,
  RunFacets,
  RunQueryFilters,
  RunSource,
  StatusFacets,
  StepLog,
  TimeRange,
  TimeSeriesBucket,
  TimeSeriesResponse,
  UnifiedRun,
} from "./types";

/**
 * Normalize workflow execution status to a unified status.
 * workflow_executions uses: pending | running | unconfirmed | success | error | skipped | not_landed | cancelled
 * direct_executions uses: pending | running | unconfirmed | completed | failed
 * We normalize to: pending | running | success | error
 */
export function normalizeStatus(
  status: string,
  source: RunSource,
  errorType?: string | null
): NormalizedStatus {
  if (source === "direct") {
    if (status === "completed") {
      return "success";
    }
    if (status === "failed") {
      return "error";
    }
  }
  if (status === "cancelled") {
    return "cancelled";
  }
  if (status === "skipped") {
    return "skipped";
  }
  if (status === "not_landed") {
    return "not_landed";
  }
  // Both sources use "unconfirmed" for a broadcast the chain has not confirmed,
  // or a run whose outcome is not read yet: not an outcome, so it reads as running.
  if (status === "unconfirmed") {
    return "running";
  }
  // Phantom rows are runs that were enqueued but never picked up; they have no
  // user-facing status of their own and surface as pending everywhere in the UI.
  if (status === "phantom") {
    return "pending";
  }
  // A failed run takes its kind's status: error_type splits External and
  // Provider out of the stored error and system_error.
  const kind = failureKindOf(status, errorType);
  if (kind) {
    return kind.status;
  }
  return status as NormalizedStatus;
}

/**
 * Map a normalized status to the direct_executions DB status values.
 */
function directDbStatuses(status: NormalizedStatus): string[] {
  if (status === "success") {
    return ["completed"];
  }
  if (status === "error") {
    return ["failed"];
  }
  if (status === "running") {
    return ["running", "unconfirmed"];
  }
  return [status];
}

/**
 * Map a normalized status to the workflow_executions DB status values.
 * Phantom maps to pending for display, so the pending filter must also match
 * phantom rows to keep the badge and filter consistent.
 */
export function workflowDbStatuses(status: NormalizedStatus): string[] {
  if (status === "pending") {
    return ["pending", "phantom"];
  }
  if (status === "running") {
    return ["running", "unconfirmed"];
  }
  const kind = FAILURE_KINDS.find((k) => k.status === status);
  return kind ? [...kind.statuses] : [status];
}

/**
 * SQL predicate selecting workflow_executions rows for a normalized status.
 * A failure kind's rows come from FAILURE_KINDS: External and Provider are
 * split out of the stored error and system_error by error_type.
 */
function workflowStatusCondition(status: NormalizedStatus): SQL {
  const kind = FAILURE_KINDS.find((k) => k.status === status);
  if (kind) {
    return failureKindSql(kind, workflowExecutions);
  }
  return sql`${workflowExecutions.status} IN (${sql.join(
    workflowDbStatuses(status).map((s) => sql`${s}`),
    sql`, `
  )})`;
}

/**
 * OR the per-status predicates together. A status filter holding several values
 * is a union, which is the whole point of the multi-select: "Errors" ticks
 * error, external_error, system_error and provider_error and asks for all of
 * them at once.
 */
function workflowStatusesCondition(statuses: NormalizedStatus[]): SQL {
  return sql`(${sql.join(
    statuses.map((status) => workflowStatusCondition(status)),
    sql` OR `
  )})`;
}

/**
 * direct_executions carries no error_type, so it has no external or system
 * failures and no refused runs. Those statuses map to values the column never
 * holds, which is correct: selecting only them returns no direct runs.
 */
function directStatusesCondition(statuses: NormalizedStatus[]): SQL {
  const dbStatuses = [...new Set(statuses.flatMap(directDbStatuses))];
  return sql`${directExecutions.status} IN (${sql.join(
    dbStatuses.map((status) => sql`${status}`),
    sql`, `
  )})`;
}

/**
 * The chains a run recorded a transaction on, read off the run row.
 *
 * `transaction_hashes` is written at terminal finalize next to `gas_used_wei`
 * (lib/workflow/executor/logging.ts) and each entry carries the chain its step
 * targeted. Unlike gas, a run legitimately spans several chains, so there is no
 * single run-level column to denormalise into -- but the array is a run-level
 * set, and retention never touches it. It is also cheap to read: a short array
 * on the run row, not the step-log `output` blobs whose de-TOASTing is what
 * saturated the database on 2026-09-02.
 */
const runTransactionNetworks = sql`(
  SELECT ARRAY_AGG(DISTINCT entry->>'network')
    FROM jsonb_array_elements(${workflowExecutions.transactionHashes}) AS entry
   WHERE entry->>'network' IS NOT NULL
)`;

/**
 * A workflow run has no single chain of its own: its chains live on its step
 * logs, the same COALESCE(column, JSONB) the listing reads them through.
 *
 * It reads the run row as well, because the step logs age out at the plan
 * window while the run row lives far longer. On step logs alone a run that
 * really did transact on the selected chain simply left the filtered list once
 * its logs were purged, and its network facet count dropped with it -- the same
 * class of silent miscount the gas buckets used to have, and fixed the same
 * way, by preferring what survives.
 */
function workflowNetworkCondition(networks: string[], scope: LogScope): SQL {
  const wanted = sql.join(
    networks.map((network) => sql`${network}`),
    sql`, `
  );
  return sql`(
    ${workflowExecutions.id} IN (
      SELECT ${workflowExecutionLogs.executionId}
      ${scopedLogs(scope)}
         AND ${stepNetwork} IN (${wanted})
    )
    OR ${runTransactionNetworks} && ARRAY[${wanted}]::text[]
  )`;
}

const RPC_ORIGINS: ReadonlySet<string> = new Set(Object.values(RpcOrigin));

/**
 * One step served by any wanted endpoint is enough: a run that read on its
 * own endpoint and fell back to KeeperHub's shows under both.
 */
function rpcEndpointMatch(
  endpoints: string[],
  origin: AnyColumn,
  configId: AnyColumn
): SQL {
  const origins = endpoints.filter((value) => RPC_ORIGINS.has(value));
  const configIds = endpoints.filter((value) => !RPC_ORIGINS.has(value));
  const arms: SQL[] = [];
  if (origins.length > 0) {
    arms.push(
      sql`${origin} IN (${sql.join(
        origins.map((value) => sql`${value}`),
        sql`, `
      )})`
    );
  }
  if (configIds.length > 0) {
    arms.push(
      sql`${configId} IN (${sql.join(
        configIds.map((value) => sql`${value}`),
        sql`, `
      )})`
    );
  }
  return sql`(${sql.join(arms, sql` OR `)})`;
}

// Probes idx_exec_logs_rpc_execution once per candidate run. The IS NOT NULL
// is what lets the planner match that partial index for a config-only match.
function workflowRpcEndpointCondition(endpoints: string[]): SQL {
  return sql`EXISTS (
    SELECT 1
      FROM ${workflowExecutionLogs}
     WHERE ${workflowExecutionLogs.executionId} = ${workflowExecutions.id}
       AND ${workflowExecutionLogs.rpcOrigin} IS NOT NULL
       AND ${rpcEndpointMatch(
         endpoints,
         workflowExecutionLogs.rpcOrigin,
         workflowExecutionLogs.rpcConfigId
       )}
  )`;
}

// The name match gets its own alias because both callers already have
// `workflows` in scope, one through a join and one through a scoping subquery.
function workflowSearchCondition(term: string): SQL {
  const pattern = likePattern(term);
  return sql`(
    ${workflowExecutions.id} ILIKE ${pattern} ESCAPE '\\'
    OR EXISTS (
      SELECT 1
        FROM ${workflows} AS search_wf
       WHERE search_wf.id = ${workflowExecutions.workflowId}
         AND search_wf.name ILIKE ${pattern} ESCAPE '\\'
    )
  )`;
}

function directSearchCondition(term: string): SQL {
  const pattern = likePattern(term);
  return sql`(
    ${directExecutions.id} ILIKE ${pattern} ESCAPE '\\'
    OR ${directExecutions.type} ILIKE ${pattern} ESCAPE '\\'
    OR ${directExecutions.network} ILIKE ${pattern} ESCAPE '\\'
  )`;
}

// Duration in milliseconds. A run still in flight has no duration, and a NULL
// comparison is false, so a duration filter drops it - which is what a reader
// asking for "runs over 30s" means.
const directDurationMs = sql`(EXTRACT(EPOCH FROM (${directExecutions.completedAt} - ${directExecutions.createdAt})) * 1000)`;

/**
 * The chain a step ran on. The denormalised column is only populated on rows
 * the executor wrote after it was added, and on what the backfill has reached,
 * so the JSONB it was derived from is still the answer for everything older.
 * Every reader has to use this same expression: matching on it while listing
 * options from the bare column offers a filter a chain it will then match, and
 * hides every chain whose column was never filled.
 */
const stepNetwork = sql`COALESCE(${workflowExecutionLogs.network}, ${logInputField("network")})`;

/**
 * What a log subquery is allowed to see. These subqueries used to be bounded by
 * nothing but the window's lower edge, so each one aggregated every tenant's
 * step logs and paid the de-TOAST and JSONB parse of `output` / `output_raw` on
 * all of them. On a table whose bulk is TOAST that is CPU, not IO, and enough
 * concurrent page loads accumulate into backends that never finish.
 */
type LogScope = {
  organizationId: string;
  rangeStart: Date;
  rangeEnd: Date;
  projectId?: string;
};

/**
 * FROM + WHERE for a scoped read of the step logs. The joins narrow the scan to
 * one organization's executions inside the window before any JSONB is touched,
 * and the caller appends its own predicates with AND.
 */
function scopedLogs(scope: LogScope): SQL {
  const project = scope.projectId
    ? sql` AND scoped_wf.project_id = ${scope.projectId}`
    : sql``;
  // Bound as ISO text: a raw template has no column to map a Date through, the
  // way the drizzle comparison helpers do.
  const from = scope.rangeStart.toISOString();
  const to = scope.rangeEnd.toISOString();
  return sql`
      FROM ${workflowExecutionLogs}
      JOIN ${workflowExecutions} AS scoped_exec
        ON scoped_exec.id = ${workflowExecutionLogs.executionId}
      JOIN ${workflows} AS scoped_wf
        ON scoped_wf.id = scoped_exec.workflow_id
     WHERE scoped_wf.organization_id = ${scope.organizationId}
       AND scoped_exec.started_at >= ${from}
       AND scoped_exec.started_at < ${to}
       AND ${workflowExecutionLogs.startedAt} >= ${from}${project}`;
}

/**
 * Gas per execution, read off the run row rather than rolled up from its steps.
 *
 * KEEP-1042 made this a correctness question, not just a cost one. Retention
 * deletes step logs at the window the organization's plan sells while the run
 * row lives far longer, so a rollup over `workflow_execution_logs` answers "no
 * gas" for a run whose logs have aged out - and a wallet-paid run then satisfies
 * the `free` predicate below. Not missing from the list: filed under the wrong
 * bucket. `workflow_executions.gas_used_wei` is written by the same finalize
 * that wrote the steps and is never purged, so it keeps answering.
 *
 * Measured against the rollup it replaces over 30 days of prod: identical
 * buckets for all 1,938,753 runs in the window.
 *
 * Uncorrelated, like the rollup was. These were correlated subqueries on
 * workflow_executions.id once, and the planner re-ran them for every candidate
 * row in the range, which is what pinned prod on 2026-09-02.
 */
function workflowGasTotals(scope: LogScope): SQL {
  const project = scope.projectId
    ? sql` AND gas_wf.project_id = ${scope.projectId}`
    : sql``;
  const from = scope.rangeStart.toISOString();
  const to = scope.rangeEnd.toISOString();
  return sql`(
    SELECT gas_exec.id AS execution_id,
           COALESCE(CAST(gas_exec.gas_used_wei AS NUMERIC), 0) AS step_gas_wei
      FROM ${workflowExecutions} AS gas_exec
      JOIN ${workflows} AS gas_wf ON gas_wf.id = gas_exec.workflow_id
     WHERE gas_wf.organization_id = ${scope.organizationId}
       AND gas_exec.started_at >= ${from}
       AND gas_exec.started_at < ${to}
       AND gas_exec.gas_used_wei IS NOT NULL${project}
  )`;
}

/**
 * The sponsored slice from the gas-credit ledger, per execution. Its
 * execution_id is nullable, and a NULL reaching a NOT IN below would make the
 * whole predicate answer NULL, so the rows are dropped here at the source.
 */
function workflowLedgerTotals(scope: LogScope): SQL {
  return sql`(
    SELECT ${gasCreditUsage.executionId} AS execution_id,
           COALESCE(SUM(CAST(${gasCreditUsage.gasCostWei} AS NUMERIC)), 0) AS sponsored_gas_wei
      FROM ${gasCreditUsage}
     WHERE ${gasCreditUsage.executionId} IS NOT NULL
       AND ${gasCreditUsage.organizationId} = ${scope.organizationId}
       -- Lower bound only, for the same reason the step scan has none: the
       -- charge is written when it settles, which can be after the window
       -- closes for a run that started just inside it. An upper bound here
       -- would drop that row and refile a sponsored run as wallet or free.
       AND ${gasCreditUsage.createdAt} >= ${scope.rangeStart.toISOString()}
     GROUP BY ${gasCreditUsage.executionId}
  )`;
}

/**
 * One predicate per gas category. Sponsored is "gas credit covered a leg";
 * wallet is "the run burned more than credit covered", which is what makes a
 * part-sponsored run answer to both. Free is the complement of the two.
 *
 * Both sources here - the run row's own `gas_used_wei` and the gas-credit
 * ledger - outlive the step logs, so the answer does not change when retention
 * removes a run's steps. The step-log marker this used to read for `sponsored`
 * is gone: `gas_credit_usage` records the same sponsorship and is never purged,
 * and on 30 days of prod the two agreed on every run.
 */
function workflowGasCondition(value: GasSpend, scope: LogScope): SQL {
  const ledger = workflowLedgerTotals(scope);
  if (value === "sponsored") {
    return sql`${workflowExecutions.id} IN (
      SELECT s.execution_id FROM ${ledger} AS s
       WHERE s.sponsored_gas_wei > 0
    )`;
  }
  const totals = workflowGasTotals(scope);
  if (value === "wallet") {
    // What the run burned, minus what credit covered. A fully sponsored run
    // nets to zero and drops out; a part-sponsored one stays, which is why it
    // answers to both this and `sponsored`.
    return sql`${workflowExecutions.id} IN (
      SELECT g.execution_id
        FROM ${totals} AS g
        LEFT JOIN ${ledger} AS s ON s.execution_id = g.execution_id
       WHERE g.step_gas_wei > COALESCE(s.sponsored_gas_wei, 0)
    )`;
  }
  // Free is "this run put no gas on a chain and drew no credit". The ledger arm
  // covers a run whose sponsorship was only ever recorded as a credit charge.
  return sql`(
    ${workflowExecutions.id} NOT IN (
      SELECT g.execution_id FROM ${totals} AS g
       WHERE g.step_gas_wei > 0
    )
    AND ${workflowExecutions.id} NOT IN (
      SELECT s.execution_id FROM ${ledger} AS s
       WHERE s.sponsored_gas_wei > 0
    )
  )`;
}

// A direct execution carries no link into the gas-credit ledger, so its spend
// can only be read as the wallet's. Selecting "sponsored" therefore returns no
// direct runs rather than guessing at them.
function directGasCondition(value: GasSpend): SQL {
  const spent = sql`(
    ${directExecutions.gasUsedWei} IS NOT NULL
    AND CAST(NULLIF(${directExecutions.gasUsedWei}, '') AS NUMERIC) > 0
  )`;
  if (value === "wallet") {
    return spent;
  }
  if (value === "free") {
    return sql`NOT ${spent}`;
  }
  return sql`false`;
}

/** The chosen categories OR together, like every other dimension. */
function gasCondition(
  gas: GasSpend[],
  predicate: (value: GasSpend) => SQL
): SQL | undefined {
  const wanted = [...new Set(gas)];
  if (wanted.length === 0 || wanted.length === 3) {
    return undefined;
  }
  return sql`(${sql.join(wanted.map(predicate), sql` OR `)})`;
}

/**
 * Every workflow-side predicate for a set of filters. `skipStatuses` lifts the
 * status dimension for the facet counts, which have to count what each status
 * would add rather than what the current status selection already shows.
 */
function workflowFilterConditions(
  filters: RunQueryFilters,
  scope: LogScope,
  skipStatuses = false
): SQL[] {
  const conditions: SQL[] = [];
  if (hasStartupFilter(filters)) {
    // Materialized: with outdated statistics Postgres would search again for every run.
    conditions.push(
      sql`${workflowExecutions.id} IN (WITH found AS MATERIALIZED (${startupUnion(filters, scope, sql`${workflowExecutions.id}`, skipStatuses)}) SELECT id FROM found)`
    );
    return conditions;
  }
  const statuses = filters.statuses ?? [];
  if (!skipStatuses && statuses.length > 0) {
    conditions.push(workflowStatusesCondition(statuses));
  }
  const networks = filters.networks ?? [];
  if (networks.length > 0) {
    conditions.push(workflowNetworkCondition(networks, scope));
  }
  const rpcEndpoints = filters.rpcEndpoints ?? [];
  if (rpcEndpoints.length > 0) {
    conditions.push(workflowRpcEndpointCondition(rpcEndpoints));
  }
  if (filters.durationMinMs !== undefined) {
    conditions.push(
      sql`${workflowExecutions.duration} >= ${filters.durationMinMs}`
    );
  }
  if (filters.durationMaxMs !== undefined) {
    conditions.push(
      sql`${workflowExecutions.duration} < ${filters.durationMaxMs}`
    );
  }
  if (filters.executionMinMs !== undefined) {
    conditions.push(sql`${executionMsSql} >= ${filters.executionMinMs}`);
  }
  if (filters.executionMaxMs !== undefined) {
    conditions.push(sql`${executionMsSql} < ${filters.executionMaxMs}`);
  }
  const search = filters.search?.trim();
  if (search) {
    conditions.push(workflowSearchCondition(search));
  }
  const gas = gasCondition(filters.gas ?? [], (value) =>
    workflowGasCondition(value, scope)
  );
  if (gas) {
    conditions.push(gas);
  }
  return conditions;
}

/** The live runs of the organization in the window, for a raw query. */
function liveRunsSql(scope: LogScope): SQL {
  const project = scope.projectId
    ? sql` AND scoped_wf.project_id = ${scope.projectId}`
    : sql``;
  return sql`${workflowExecutions.workflowId} IN (
      SELECT scoped_wf.id FROM ${workflows} AS scoped_wf
       WHERE scoped_wf.organization_id = ${scope.organizationId}${project}
    )
    AND ${workflowExecutions.startedAt} >= ${scope.rangeStart.toISOString()}
    AND ${workflowExecutions.startedAt} < ${scope.rangeEnd.toISOString()}
    AND ${workflowExecutions.deletedAt} IS NULL`;
}

function withoutStartupFilter(filters: RunQueryFilters): RunQueryFilters {
  return {
    ...filters,
    startTypes: undefined,
    lowLatencyMissed: undefined,
    startupMinMs: undefined,
    startupMaxMs: undefined,
  };
}

/** The live runs that match every filter but the Startup one. */
function otherFiltersSql(
  filters: RunQueryFilters,
  scope: LogScope,
  skipStatuses = false
): SQL {
  return sql.join(
    [
      liveRunsSql(scope),
      ...workflowFilterConditions(
        withoutStartupFilter(filters),
        scope,
        skipStatuses
      ),
    ],
    sql` AND `
  );
}

/**
 * The runs a Startup filter finds: one SELECT for each kind of run, because
 * one condition over all three can use none of their indexes.
 */
function startupUnion(
  filters: RunQueryFilters,
  scope: LogScope,
  columns: SQL,
  skipStatuses = false,
  tail: SQL = sql``
): SQL {
  const others = otherFiltersSql(filters, scope, skipStatuses);
  return sql.join(
    startupFilterArms(filters, new Date()).map(
      (arm) =>
        sql`(SELECT ${columns} FROM ${workflowExecutions} WHERE ${others} AND ${arm}${tail})`
    ),
    sql` UNION ALL `
  );
}

function directFilterConditions(
  filters: RunQueryFilters,
  skipStatuses = false
): SQL[] {
  const conditions: SQL[] = [];
  const statuses = filters.statuses ?? [];
  if (!skipStatuses && statuses.length > 0) {
    conditions.push(directStatusesCondition(statuses));
  }
  const networks = filters.networks ?? [];
  if (networks.length > 0) {
    conditions.push(
      sql`${directExecutions.network} IN (${sql.join(
        networks.map((network) => sql`${network}`),
        sql`, `
      )})`
    );
  }
  const rpcEndpoints = filters.rpcEndpoints ?? [];
  if (rpcEndpoints.length > 0) {
    conditions.push(
      rpcEndpointMatch(
        rpcEndpoints,
        directExecutions.rpcOrigin,
        directExecutions.rpcConfigId
      )
    );
  }
  if (filters.durationMinMs !== undefined) {
    conditions.push(sql`${directDurationMs} >= ${filters.durationMinMs}`);
  }
  if (filters.durationMaxMs !== undefined) {
    conditions.push(sql`${directDurationMs} < ${filters.durationMaxMs}`);
  }
  if (filters.executionMinMs !== undefined) {
    conditions.push(sql`${directDurationMs} >= ${filters.executionMinMs}`);
  }
  if (filters.executionMaxMs !== undefined) {
    conditions.push(sql`${directDurationMs} < ${filters.executionMaxMs}`);
  }
  const search = filters.search?.trim();
  if (search) {
    conditions.push(directSearchCondition(search));
  }
  const gas = gasCondition(filters.gas ?? [], directGasCondition);
  if (gas) {
    conditions.push(gas);
  }
  return conditions;
}

/** Whether each source is in play, given the source filter and project scope. */
function resolveSources(
  filters: RunQueryFilters,
  projectId: string | undefined
): { workflow: boolean; direct: boolean } {
  const selected = filters.sources ?? [];
  const all = selected.length === 0;
  return {
    workflow: all || selected.includes("workflow"),
    // A project scopes to its workflows, and a direct execution belongs to no
    // workflow, so no direct run can be in a project. It has no Startup either.
    direct:
      (all || selected.includes("direct")) &&
      !projectId &&
      !hasStartupFilter(filters),
  };
}

/**
 * Parse a bucket row into a TimeSeriesBucket.
 */
function parseBucketRow(row: {
  bucket: string;
  success: string;
  error: string;
  cancelled: string;
  skipped: string;
  notLanded: string;
  pending: string;
  running: string;
}): TimeSeriesBucket {
  return {
    timestamp: new Date(row.bucket).toISOString(),
    success: Number(row.success) || 0,
    error: Number(row.error) || 0,
    cancelled: Number(row.cancelled) || 0,
    skipped: Number(row.skipped) || 0,
    notLanded: Number(row.notLanded) || 0,
    pending: Number(row.pending) || 0,
    running: Number(row.running) || 0,
  };
}

/**
 * Merge a parsed bucket into an existing map, summing values.
 */
function addBucketToMap(
  map: Map<string, TimeSeriesBucket>,
  bucket: TimeSeriesBucket
): void {
  const existing = map.get(bucket.timestamp);
  if (existing) {
    existing.success += bucket.success;
    existing.error += bucket.error;
    existing.cancelled += bucket.cancelled;
    existing.skipped += bucket.skipped;
    existing.notLanded += bucket.notLanded;
    existing.pending += bucket.pending;
    existing.running += bucket.running;
  } else {
    map.set(bucket.timestamp, { ...bucket });
  }
}

/**
 * Only named ranges are cached. A custom range carries caller-supplied
 * start/end strings that are effectively single-use and unbounded, so keying
 * the per-process cache on them would grow the Map without limit for no
 * hit-rate benefit (and is a cheap memory-pressure vector). Recompute those
 * directly; the named ranges are what the dashboard and SSE push hammer.
 */
export function isCacheableRange(
  range: TimeRange,
  customStart?: string,
  customEnd?: string
): boolean {
  return (
    range !== "custom" && customStart === undefined && customEnd === undefined
  );
}

/**
 * Fetch KPI summary for the analytics dashboard. Named ranges are cached per
 * (org, range, project) - both the GET route and the SSE summary push go
 * through here, so the cache covers the dominant recompute path. Custom ranges
 * bypass the cache (see isCacheableRange).
 */
export function getAnalyticsSummary(
  organizationId: string,
  range: TimeRange,
  customStart?: string,
  customEnd?: string,
  projectId?: string
): Promise<AnalyticsSummary> {
  const compute = () =>
    computeAnalyticsSummary(
      organizationId,
      range,
      customStart,
      customEnd,
      projectId
    );
  if (!isCacheableRange(range, customStart, customEnd)) {
    return compute();
  }
  return cachedAnalytics(
    analyticsCacheKey("summary", [organizationId, range, projectId]),
    compute
  );
}

async function computeAnalyticsSummary(
  organizationId: string,
  range: TimeRange,
  customStart?: string,
  customEnd?: string,
  projectId?: string
): Promise<AnalyticsSummary> {
  const rangeStart = getTimeRangeStart(range, customStart);
  const rangeEnd = getTimeRangeEnd(customEnd);

  const skipDirect = Boolean(projectId);

  const [
    workflowStats,
    directStats,
    activeWorkflows,
    activeDirects,
    previousPeriod,
    workflowGasWei,
    sponsoredGasWei,
  ] = await Promise.all([
    getWorkflowCounts(organizationId, rangeStart, rangeEnd, projectId),
    skipDirect
      ? {
          total: 0,
          success: 0,
          error: 0,
          durationSum: 0,
          durationCount: 0,
          totalGasWei: "0",
        }
      : getDirectCounts(organizationId, rangeStart, rangeEnd),
    getActiveWorkflowCount(organizationId, projectId),
    skipDirect ? 0 : getActiveDirectCount(organizationId),
    getPreviousPeriodSummary(
      organizationId,
      range,
      customStart,
      customEnd,
      projectId
    ),
    getWorkflowGasTotal(organizationId, rangeStart, rangeEnd, projectId),
    getSponsoredGasTotal(organizationId, rangeStart, rangeEnd, projectId),
  ]);

  const totalRuns = workflowStats.total + directStats.total;
  const successCount = workflowStats.success + directStats.success;
  const errorCount = workflowStats.error + directStats.error;
  const cancelledCount = workflowStats.cancelled;
  const skippedCount = workflowStats.skipped;
  const notLandedCount = workflowStats.notLanded;
  const successRate = totalRuns > 0 ? successCount / totalRuns : 0;

  const avgDurationMs = computeAvgDuration(
    workflowStats.durationSum + directStats.durationSum,
    workflowStats.durationCount + directStats.durationCount
  );

  const totalGasWei = addBigIntStrings(directStats.totalGasWei, workflowGasWei);

  return {
    totalRuns,
    successCount,
    errorCount,
    cancelledCount,
    skippedCount,
    notLandedCount,
    successRate,
    avgDurationMs,
    totalGasWei,
    sponsoredGasWei,
    activeRuns: activeWorkflows + activeDirects,
    previousPeriod,
  };
}

async function getWorkflowCounts(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  projectId?: string
): Promise<{
  total: number;
  success: number;
  error: number;
  cancelled: number;
  skipped: number;
  notLanded: number;
  durationSum: number;
  durationCount: number;
}> {
  const result = await db
    .select({
      success: sql<number>`SUM(CASE WHEN ${workflowExecutions.status} = 'success' THEN 1 ELSE 0 END)`,
      error: sql<number>`SUM(CASE WHEN ${inArray(workflowExecutions.status, [...ERROR_STATUSES])} THEN 1 ELSE 0 END)`,
      cancelled: sql<number>`SUM(CASE WHEN ${workflowExecutions.status} = 'cancelled' THEN 1 ELSE 0 END)`,
      skipped: sql<number>`SUM(CASE WHEN ${workflowExecutions.status} = 'skipped' THEN 1 ELSE 0 END)`,
      notLanded: sql<number>`SUM(CASE WHEN ${workflowExecutions.status} = 'not_landed' THEN 1 ELSE 0 END)`,
      durationSum: sql<number>`COALESCE(SUM(${workflowExecutions.duration}), 0)`,
      durationCount: sql<number>`SUM(CASE WHEN ${workflowExecutions.duration} IS NOT NULL THEN 1 ELSE 0 END)`,
    })
    .from(workflowExecutions)
    .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
    .where(
      and(
        eq(workflows.organizationId, organizationId),
        projectId ? eq(workflows.projectId, projectId) : undefined,
        gte(workflowExecutions.startedAt, rangeStart),
        lt(workflowExecutions.startedAt, rangeEnd)
      )
    );

  const row = result[0];
  const success = Number(row?.success) || 0;
  const error = Number(row?.error) || 0;
  // Total counts only completed runs (success + error). Pending, running,
  // cancelled, skipped and not landed runs are excluded so the success rate and
  // Total Runs KPI ignore in-flight runs, cancellations, runs that never started
  // (refused, or skipped behind a still-running run) and transactions that were
  // not included.
  return {
    total: success + error,
    success,
    error,
    cancelled: Number(row?.cancelled) || 0,
    skipped: Number(row?.skipped) || 0,
    notLanded: Number(row?.notLanded) || 0,
    durationSum: Number(row?.durationSum) || 0,
    durationCount: Number(row?.durationCount) || 0,
  };
}

async function getDirectCounts(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date
): Promise<{
  total: number;
  success: number;
  error: number;
  durationSum: number;
  durationCount: number;
  totalGasWei: string;
}> {
  const result = await db
    .select({
      success: sql<number>`SUM(CASE WHEN ${directExecutions.status} = 'completed' THEN 1 ELSE 0 END)`,
      error: sql<number>`SUM(CASE WHEN ${directExecutions.status} = 'failed' THEN 1 ELSE 0 END)`,
      durationSum: sql<number>`COALESCE(SUM(EXTRACT(EPOCH FROM (${directExecutions.completedAt} - ${directExecutions.createdAt})) * 1000), 0)`,
      durationCount: sql<number>`SUM(CASE WHEN ${directExecutions.completedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
      totalGasWei: sql<string>`COALESCE(SUM(CAST(${directExecutions.gasUsedWei} AS NUMERIC)), 0)::text`,
    })
    .from(directExecutions)
    .where(
      and(
        eq(directExecutions.organizationId, organizationId),
        gte(directExecutions.createdAt, rangeStart),
        lt(directExecutions.createdAt, rangeEnd)
      )
    );

  const row = result[0];
  const success = Number(row?.success) || 0;
  const error = Number(row?.error) || 0;
  // Completed runs only (see getWorkflowCounts): pending and running direct
  // executions are excluded from the total and the success rate.
  return {
    total: success + error,
    success,
    error,
    durationSum: Number(row?.durationSum) || 0,
    durationCount: Number(row?.durationCount) || 0,
    totalGasWei: row?.totalGasWei ?? "0",
  };
}

function getActiveWorkflowCount(
  organizationId: string,
  projectId?: string
): Promise<number> {
  return db
    .select({ count: count() })
    .from(workflowExecutions)
    .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
    .where(
      and(
        eq(workflows.organizationId, organizationId),
        projectId ? eq(workflows.projectId, projectId) : undefined,
        sql`${workflowExecutions.status} IN ('pending', 'running')`
      )
    )
    .then((r) => Number(r[0]?.count) || 0);
}

function getActiveDirectCount(organizationId: string): Promise<number> {
  return db
    .select({ count: count() })
    .from(directExecutions)
    .where(
      and(
        eq(directExecutions.organizationId, organizationId),
        sql`${directExecutions.status} IN ('pending', 'running', 'unconfirmed')`
      )
    )
    .then((r) => Number(r[0]?.count) || 0);
}

async function getPreviousPeriodSummary(
  organizationId: string,
  range: TimeRange,
  customStart?: string,
  customEnd?: string,
  projectId?: string
): Promise<AnalyticsSummary["previousPeriod"]> {
  const { start, end } = getPreviousPeriodStart(range, customStart, customEnd);
  const skipDirect = Boolean(projectId);

  const [workflowStats, directStats, workflowGasWei, sponsoredGasWei] =
    await Promise.all([
      getWorkflowCounts(organizationId, start, end, projectId),
      skipDirect
        ? {
            total: 0,
            success: 0,
            error: 0,
            durationSum: 0,
            durationCount: 0,
            totalGasWei: "0",
          }
        : getDirectCounts(organizationId, start, end),
      getWorkflowGasTotal(organizationId, start, end, projectId),
      getSponsoredGasTotal(organizationId, start, end, projectId),
    ]);

  return {
    totalRuns: workflowStats.total + directStats.total,
    successCount: workflowStats.success + directStats.success,
    errorCount: workflowStats.error + directStats.error,
    cancelledCount: workflowStats.cancelled,
    skippedCount: workflowStats.skipped,
    notLandedCount: workflowStats.notLanded,
    avgDurationMs: computeAvgDuration(
      workflowStats.durationSum + directStats.durationSum,
      workflowStats.durationCount + directStats.durationCount
    ),
    totalGasWei: addBigIntStrings(directStats.totalGasWei, workflowGasWei),
    sponsoredGasWei,
  };
}

/**
 * Sum of gas paid by KeeperHub sponsorship over the window (in wei), read from
 * the gas_credit_usage ledger but scoped to the same runs `getWorkflowGasTotal`
 * counts: joined through the execution, windowed on `started_at`, and limited
 * to runs that have already written their `gas_used_wei` rollup.
 *
 * The scoping is what lets the KPI derive the wallet share by subtraction. The
 * ledger inserts per confirmed transaction while the rollup is only written at
 * finalize, so summing the ledger on its own axis would subtract gas from runs
 * that have not landed in the total yet - on a 1h range that is the normal
 * case, not an edge, and it would drive the wallet figure to zero. The join
 * also makes the figure project-attributable, where the raw ledger is not.
 *
 * Caveat: this sums native gas across chains and the Gas Spent KPI renders it
 * as ETH, so a non-ETH chain's gas (e.g. Polygon's POL) is counted as ETH. It
 * is a deliberate single-figure approximation that mirrors the existing
 * cross-chain Gas Spent headline; the accurate per-network breakdown lives on
 * the Billing gas-sponsorship panel and the runs table.
 */
async function getSponsoredGasTotal(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  projectId?: string
): Promise<string> {
  const result = await db
    .select({
      totalWei: sql<string>`COALESCE(SUM(CAST(${gasCreditUsage.gasCostWei} AS NUMERIC)), 0)::text`,
    })
    .from(gasCreditUsage)
    .innerJoin(
      workflowExecutions,
      eq(workflowExecutions.id, gasCreditUsage.executionId)
    )
    .innerJoin(workflows, eq(workflows.id, workflowExecutions.workflowId))
    .where(
      and(
        eq(gasCreditUsage.organizationId, organizationId),
        eq(workflows.organizationId, organizationId),
        projectId ? eq(workflows.projectId, projectId) : undefined,
        isNotNull(workflowExecutions.gasUsedWei),
        gte(workflowExecutions.startedAt, rangeStart),
        lt(workflowExecutions.startedAt, rangeEnd)
      )
    );
  return result[0]?.totalWei ?? "0";
}

/**
 * Chains a run touched, from two sources that each miss cases the other covers:
 * the step logs name a chain only when the step's own input carried one, and
 * the sponsorship ledger names one only for transactions KeeperHub paid for.
 * A run whose spend is ledger-only would otherwise have no chain at all.
 */
function unionNetworks(
  fromLogs: string[] | null,
  fromLedger: string[] | null,
  fromTransactions?: TransactionHashEntry[] | null
): string[] {
  return [
    ...new Set([
      ...(fromLogs ?? []),
      ...(fromLedger ?? []),
      ...(fromTransactions ?? [])
        .map((entry) => entry.network)
        .filter((network): network is string => Boolean(network)),
    ]),
  ];
}

/** The first of these that names a real amount, treating "0" as absent. */
function firstNonZero(...values: Array<string | null>): string | null {
  for (const value of values) {
    if (value && value !== "0") {
      return value;
    }
  }
  return null;
}

function computeAvgDuration(sum: number, durationCount: number): number | null {
  if (durationCount === 0) {
    return null;
  }
  return Math.round(sum / durationCount);
}

function addBigIntStrings(a: string, b: string): string {
  return (BigInt(a || "0") + BigInt(b || "0")).toString();
}

async function getWorkflowGasTotal(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  projectId?: string
): Promise<string> {
  // Reads the denormalised run-total `gas_used_wei` written at finalize
  // (lib/workflow/executor/logging.ts) instead of re-summing the per-step logs
  // JSONB. No logs join, no JSONB parse, no TOAST detoast - the org+window slice
  // is aggregated straight off workflow_executions. SUM skips NULL, so runs with
  // no gas need no explicit filter.
  //
  // The window is now `workflow_executions.started_at` (when the run started),
  // not the per-step `started_at`. Since the column is a run-level rollup that
  // is the correct axis, and it matches every other summary metric, which is
  // already keyed to run start. Boundary-straddling runs can reattribute by the
  // gap between run start and a late step; immaterial at dashboard granularity.
  const result = await db
    .select({
      totalGas: sql<string>`COALESCE(SUM(CAST(${workflowExecutions.gasUsedWei} AS NUMERIC)), 0)::text`,
    })
    .from(workflowExecutions)
    .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
    .where(
      and(
        eq(workflows.organizationId, organizationId),
        projectId ? eq(workflows.projectId, projectId) : undefined,
        gte(workflowExecutions.startedAt, rangeStart),
        lt(workflowExecutions.startedAt, rangeEnd)
      )
    );

  return result[0]?.totalGas ?? "0";
}

/**
 * Fetch time-series bucketed data for charts. Named ranges cached per
 * (org, range, project, zone); custom ranges bypass the cache (see
 * isCacheableRange).
 */
export function getTimeSeries(
  organizationId: string,
  range: TimeRange,
  customStart?: string,
  customEnd?: string,
  projectId?: string,
  timeZone = "UTC"
): Promise<TimeSeriesResponse> {
  const compute = () =>
    computeTimeSeries(
      organizationId,
      range,
      customStart,
      customEnd,
      projectId,
      timeZone
    );
  if (!isCacheableRange(range, customStart, customEnd)) {
    return compute();
  }
  return cachedAnalytics(
    analyticsCacheKey("time-series", [
      organizationId,
      range,
      projectId,
      timeZone.toLowerCase(),
    ]),
    compute
  );
}

/**
 * Above this many buckets the zero-fill is skipped: the chart is already past
 * the point of being readable, and a hand-picked range of arbitrary width
 * should not turn into an unbounded generate_series.
 */
const MAX_FILLED_BUCKETS = 1000;

/** Ordinal of the bucket expression in both time-series select lists. */
const BUCKET_COLUMN = sql`1`;

async function computeTimeSeries(
  organizationId: string,
  range: TimeRange,
  customStart?: string,
  customEnd?: string,
  projectId?: string,
  timeZone = "UTC"
): Promise<TimeSeriesResponse> {
  const { start: rangeStart, end: rangeEnd } = getTimeRangeWindow(
    range,
    customStart,
    customEnd
  );
  const { intervalMs, sqlInterval } = getBucketInterval(
    rangeEnd.getTime() - rangeStart.getTime()
  );
  const bucketExpr = bucketSql(sqlInterval, timeZone);

  const workflowBuckets = await db
    .select({
      bucket: sql<string>`${bucketExpr(workflowExecutions.startedAt)}`,
      success: sql<string>`SUM(CASE WHEN ${workflowExecutions.status} = 'success' THEN 1 ELSE 0 END)`,
      error: sql<string>`SUM(CASE WHEN ${inArray(workflowExecutions.status, [...ERROR_STATUSES])} THEN 1 ELSE 0 END)`,
      cancelled: sql<string>`SUM(CASE WHEN ${workflowExecutions.status} = 'cancelled' THEN 1 ELSE 0 END)`,
      skipped: sql<string>`SUM(CASE WHEN ${workflowExecutions.status} = 'skipped' THEN 1 ELSE 0 END)`,
      notLanded: sql<string>`SUM(CASE WHEN ${workflowExecutions.status} = 'not_landed' THEN 1 ELSE 0 END)`,
      pending: sql<string>`SUM(CASE WHEN ${workflowExecutions.status} = 'pending' THEN 1 ELSE 0 END)`,
      running: sql<string>`SUM(CASE WHEN ${workflowExecutions.status} = 'running' THEN 1 ELSE 0 END)`,
    })
    .from(workflowExecutions)
    .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
    .where(
      and(
        eq(workflows.organizationId, organizationId),
        projectId ? eq(workflows.projectId, projectId) : undefined,
        gte(workflowExecutions.startedAt, rangeStart),
        lt(workflowExecutions.startedAt, rangeEnd)
      )
    )
    // By ordinal, not by repeating the expression: the zone is a bound
    // parameter, and the same expression written twice carries two different
    // placeholders, which Postgres will not match up as one grouping key.
    .groupBy(BUCKET_COLUMN)
    .orderBy(sql`${BUCKET_COLUMN} ASC`);

  const directBuckets = projectId
    ? []
    : await db
        .select({
          bucket: sql<string>`${bucketExpr(directExecutions.createdAt)}`,
          success: sql<string>`SUM(CASE WHEN ${directExecutions.status} = 'completed' THEN 1 ELSE 0 END)`,
          error: sql<string>`SUM(CASE WHEN ${directExecutions.status} = 'failed' THEN 1 ELSE 0 END)`,
          cancelled: sql<string>`0`,
          skipped: sql<string>`0`,
          notLanded: sql<string>`0`,
          pending: sql<string>`SUM(CASE WHEN ${directExecutions.status} = 'pending' THEN 1 ELSE 0 END)`,
          running: sql<string>`SUM(CASE WHEN ${directExecutions.status} IN ('running', 'unconfirmed') THEN 1 ELSE 0 END)`,
        })
        .from(directExecutions)
        .where(
          and(
            eq(directExecutions.organizationId, organizationId),
            gte(directExecutions.createdAt, rangeStart),
            lt(directExecutions.createdAt, rangeEnd)
          )
        )
        .groupBy(BUCKET_COLUMN)
        .orderBy(sql`${BUCKET_COLUMN} ASC`);

  const populated = mergeBuckets(
    workflowBuckets as BucketRow[],
    directBuckets as BucketRow[]
  );

  const skeleton = await bucketSkeleton(
    rangeStart,
    rangeEnd,
    intervalMs,
    sqlInterval,
    timeZone
  );

  return { buckets: fillBuckets(skeleton, populated), intervalMs };
}

/**
 * Every bucket the window covers, whether or not anything ran in it. Without
 * this a quiet period is not a flat line, it is a gap - and the current bucket
 * disappears from the axis entirely until the first run of the day lands.
 *
 * Generated in SQL, stepping in the viewer's local wall clock, so a day is
 * still a day across a DST transition.
 */
export async function bucketSkeleton(
  rangeStart: Date,
  rangeEnd: Date,
  intervalMs: number,
  sqlInterval: BucketSqlInterval,
  timeZone: string,
  run: QueryRunner = untimed
): Promise<string[]> {
  if (
    (rangeEnd.getTime() - rangeStart.getTime()) / intervalMs >
    MAX_FILLED_BUCKETS
  ) {
    return [];
  }

  const localStart = sql`${rangeStart.toISOString()}::timestamptz AT TIME ZONE ${timeZone}`;
  const localEnd = sql`${rangeEnd.toISOString()}::timestamptz AT TIME ZONE ${timeZone}`;
  const rows = await run((client) =>
    client.execute<{ bucket: string }>(sql`
    SELECT generate_series(
      ${truncLocal(sqlInterval, localStart)},
      ${localEnd},
      ${sqlInterval}::interval
    ) AT TIME ZONE ${timeZone} AS bucket
  `)
  );

  // The hour a clock skips falls on the next one, which must not come twice.
  return [...new Set(rows.map((row) => new Date(row.bucket).toISOString()))];
}

/**
 * Overlay the counted buckets onto the skeleton. An empty skeleton (the window
 * was too wide to fill) leaves the counted buckets exactly as they were.
 */
function fillBuckets(
  skeleton: string[],
  populated: TimeSeriesBucket[]
): TimeSeriesBucket[] {
  if (skeleton.length === 0) {
    return populated;
  }
  const byTimestamp = new Map(populated.map((b) => [b.timestamp, b]));
  return skeleton.map(
    (timestamp) =>
      byTimestamp.get(timestamp) ?? {
        timestamp,
        success: 0,
        error: 0,
        cancelled: 0,
        skipped: 0,
        notLanded: 0,
        pending: 0,
        running: 0,
      }
  );
}

/**
 * Truncate a local (naive) timestamp expression to the start of its bucket.
 * Postgres has no date_trunc unit for 6 hours or 5 minutes, so those two floor
 * the sub-unit by hand.
 */
function truncLocal(
  sqlInterval: BucketSqlInterval,
  local: ReturnType<typeof sql>
): ReturnType<typeof sql> {
  if (sqlInterval === "1 day") {
    return sql`date_trunc('day', ${local})`;
  }
  if (sqlInterval === "6 hours") {
    return sql`date_trunc('day', ${local}) + FLOOR(EXTRACT(HOUR FROM ${local}) / 6) * INTERVAL '6 hours'`;
  }
  if (sqlInterval === "5 minutes") {
    return sql`date_trunc('hour', ${local}) + FLOOR(EXTRACT(MINUTE FROM ${local}) / 5) * 5 * INTERVAL '1 minute'`;
  }
  return sql`date_trunc('hour', ${local})`;
}

/**
 * Build a SQL fragment that truncates a timestamp column to the given bucket.
 *
 * The columns are `timestamp without time zone` holding UTC, and truncating
 * them as-is bucketed by the UTC day. Rendered back in a viewer west of UTC
 * that reads as the previous day, so the current day never appeared on the
 * chart. The column is moved into the viewer's zone before truncating and the
 * bucket start is handed back as a real instant.
 */
export function bucketSql(
  sqlInterval: BucketSqlInterval,
  timeZone: string
): (col: AnyColumn) => ReturnType<typeof sql> {
  return (col) => {
    const local = sql`(${col} AT TIME ZONE 'UTC' AT TIME ZONE ${timeZone})`;
    return sql`((${truncLocal(sqlInterval, local)}) AT TIME ZONE ${timeZone})`;
  };
}

type BucketRow = {
  bucket: string;
  success: string;
  error: string;
  cancelled: string;
  skipped: string;
  notLanded: string;
  pending: string;
  running: string;
};

function mergeBuckets(
  workflowRows: BucketRow[],
  directRows: BucketRow[]
): TimeSeriesBucket[] {
  const map = new Map<string, TimeSeriesBucket>();

  for (const row of workflowRows) {
    addBucketToMap(map, parseBucketRow(row));
  }

  for (const row of directRows) {
    addBucketToMap(map, parseBucketRow(row));
  }

  return [...map.values()].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp)
  );
}

/**
 * Fetch gas breakdown by network. Named ranges cached per (org, range,
 * project); custom ranges bypass the cache (see isCacheableRange).
 */
export function getNetworkBreakdown(
  organizationId: string,
  range: TimeRange,
  customStart?: string,
  customEnd?: string,
  projectId?: string
): Promise<NetworkBreakdown[]> {
  const compute = () =>
    computeNetworkBreakdown(
      organizationId,
      range,
      customStart,
      customEnd,
      projectId
    );
  if (!isCacheableRange(range, customStart, customEnd)) {
    return compute();
  }
  return cachedAnalytics(
    analyticsCacheKey("networks", [organizationId, range, projectId]),
    compute
  );
}

async function computeNetworkBreakdown(
  organizationId: string,
  range: TimeRange,
  customStart?: string,
  customEnd?: string,
  projectId?: string
): Promise<NetworkBreakdown[]> {
  const rangeStart = getTimeRangeStart(range, customStart);
  const rangeEnd = getTimeRangeEnd(customEnd);
  const skipDirect = Boolean(projectId);

  const [directResult, workflowResult] = await Promise.all([
    skipDirect
      ? ([] as {
          network: string;
          totalGasWei: string;
          executionCount: number;
          successCount: number;
          errorCount: number;
        }[])
      : db
          .select({
            network: directExecutions.network,
            totalGasWei: sql<string>`COALESCE(SUM(CAST(${directExecutions.gasUsedWei} AS NUMERIC)), 0)::text`,
            // Settled runs only, so in-flight direct executions do not
            // inflate the per-network execution count.
            executionCount: sql<number>`SUM(CASE WHEN ${directExecutions.status} IN ('completed', 'failed') THEN 1 ELSE 0 END)`,
            successCount: sql<number>`SUM(CASE WHEN ${directExecutions.status} = 'completed' THEN 1 ELSE 0 END)`,
            errorCount: sql<number>`SUM(CASE WHEN ${directExecutions.status} = 'failed' THEN 1 ELSE 0 END)`,
          })
          .from(directExecutions)
          .where(
            and(
              eq(directExecutions.organizationId, organizationId),
              gte(directExecutions.createdAt, rangeStart),
              lt(directExecutions.createdAt, rangeEnd)
            )
          )
          .groupBy(directExecutions.network),
    // Reads the denormalised network / gas_used_wei columns instead of
    // re-parsing the double-encoded input/output JSONB per row, which is what
    // pushed this query past the 100s edge timeout on large orgs. The columns
    // are populated by lib/workflow/executor/logging.ts and backfilled by
    // scripts/backfill-exec-log-network-gas.ts; they agree value-for-value with
    // the JSONB extraction the rest of the readers use.
    db
      .select({
        network: workflowExecutionLogs.network,
        totalGasWei: sql<string>`COALESCE(SUM(${workflowExecutionLogs.gasUsedWei}), 0)::text`,
        executionCount: count(),
        successCount: sql<number>`SUM(CASE WHEN ${workflowExecutionLogs.status} = 'success' THEN 1 ELSE 0 END)`,
        errorCount: sql<number>`SUM(CASE WHEN ${workflowExecutionLogs.status} = 'error' THEN 1 ELSE 0 END)`,
      })
      .from(workflowExecutionLogs)
      .innerJoin(
        workflowExecutions,
        eq(workflowExecutionLogs.executionId, workflowExecutions.id)
      )
      .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
      .where(
        and(
          eq(workflows.organizationId, organizationId),
          projectId ? eq(workflows.projectId, projectId) : undefined,
          gte(workflowExecutionLogs.startedAt, rangeStart),
          lt(workflowExecutionLogs.startedAt, rangeEnd),
          isNotNull(workflowExecutionLogs.gasUsedWei)
        )
      )
      .groupBy(workflowExecutionLogs.network),
  ]);

  const networkMap = new Map<string, NetworkBreakdown>();

  for (const row of directResult) {
    const networkKey = row.network ?? "unknown";
    networkMap.set(networkKey, {
      network: networkKey,
      totalGasWei: row.totalGasWei,
      executionCount: Number(row.executionCount),
      successCount: Number(row.successCount),
      errorCount: Number(row.errorCount),
    });
  }

  for (const row of workflowResult) {
    // A gas-bearing step whose chain was never recorded used to be skipped
    // outright, so its gas vanished from the breakdown rather than showing up
    // anywhere. Bucket it the way the direct arm above already buckets its
    // own unnamed chains, so the totals stay whole.
    const network = row.network ?? "unknown";
    const existing = networkMap.get(network);
    if (existing) {
      existing.totalGasWei = addBigIntStrings(
        existing.totalGasWei,
        row.totalGasWei
      );
      existing.executionCount += Number(row.executionCount);
      existing.successCount += Number(row.successCount);
      existing.errorCount += Number(row.errorCount);
    } else {
      networkMap.set(network, {
        network,
        totalGasWei: row.totalGasWei,
        executionCount: Number(row.executionCount),
        successCount: Number(row.successCount),
        errorCount: Number(row.errorCount),
      });
    }
  }

  return [...networkMap.values()].sort((a, b) => {
    const diff = BigInt(b.totalGasWei) - BigInt(a.totalGasWei);
    if (diff > BigInt(0)) {
      return 1;
    }
    if (diff < BigInt(0)) {
      return -1;
    }
    return 0;
  });
}

/**
 * Fetch unified runs with page-based or cursor-based pagination.
 * Merges workflow and direct runs, sorts by time, then applies
 * offset for the requested page. Runs fetch + count in parallel.
 */
export async function getUnifiedRuns(
  organizationId: string,
  range: TimeRange,
  options: RunQueryFilters & {
    cursor?: string;
    page?: number;
    limit?: number;
    customStart?: string;
    customEnd?: string;
    projectId?: string;
    /** False leaves the total uncounted. */
    withTotal?: boolean;
  } = {}
): Promise<{
  runs: UnifiedRun[];
  nextCursor: string | null;
  total: number | null;
  page: number;
  pageSize: number;
  /**
   * KEEP-1042: the instant before which this organization's step logs have been
   * removed. Run rows outlive their steps, so the table can legitimately list a
   * run whose Gas and Network cells have nothing behind them and whose expanded
   * view has no steps. Without this the UI cannot tell that from a run that
   * never recorded any, and shows the same blank for both.
   */
  stepLogRetentionCutoff: string | null;
}> {
  const {
    cursor,
    page = 1,
    limit = 50,
    customStart,
    customEnd,
    projectId,
    withTotal = true,
    ...filters
  } = options;
  const rangeStart = getTimeRangeStart(range, customStart);
  const rangeEnd = getTimeRangeEnd(customEnd);
  const pageLimit = Math.min(limit, MAX_RUN_LIMIT);
  if (hasStartupFilter(filters)) {
    return getStartupFilteredRuns(
      { organizationId, rangeStart, rangeEnd, projectId },
      filters,
      { cursor, page, pageLimit, withTotal }
    );
  }
  const wanted = resolveSources(filters, projectId);
  const offset = cursor ? 0 : (page - 1) * pageLimit;

  // Fetch enough rows from each source to fill the requested page after merging.
  // We need offset + pageLimit + 1 rows from each source to correctly paginate
  // the merged, sorted result set.
  const fetchLimit = cursor ? pageLimit + 1 : offset + pageLimit + 1;

  // Fire run fetches and count queries in parallel. The retention cutoff joins
  // them rather than running on its own: it is a single indexed row read, and
  // serialising it would add a round trip to every page of the runs table.
  const [workflowRuns, directRuns, total, stepLogRetentionCutoff] =
    await Promise.all([
      wanted.workflow
        ? fetchWorkflowRuns(
            organizationId,
            rangeStart,
            rangeEnd,
            filters,
            cursorTime(cursor),
            fetchLimit,
            projectId
          )
        : ([] as UnifiedRun[]),
      wanted.direct
        ? fetchDirectRuns(
            organizationId,
            rangeStart,
            rangeEnd,
            filters,
            cursorTime(cursor),
            fetchLimit
          )
        : ([] as UnifiedRun[]),
      withTotal
        ? getUnifiedRunsTotal(
            organizationId,
            rangeStart,
            rangeEnd,
            filters,
            projectId
          )
        : null,
      getOrgLogRetentionCutoff(organizationId, getRetentionConfig()),
    ]);

  // Merge both sources, sort by time, then apply offset for the requested page
  const allRuns = [...workflowRuns, ...directRuns].sort(
    (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
  );

  const sliceStart = cursor ? 0 : offset;
  const sliced = allRuns.slice(sliceStart, sliceStart + pageLimit + 1);
  const hasMore = sliced.length > pageLimit;
  const pagedRuns = sliced.slice(0, pageLimit);
  const nextCursor = hasMore ? (pagedRuns.at(-1)?.startedAt ?? null) : null;

  return {
    runs: await attachRowInfo(organizationId, pagedRuns),
    nextCursor,
    total,
    page,
    pageSize: pageLimit,
    stepLogRetentionCutoff: stepLogRetentionCutoff?.toISOString() ?? null,
  };
}

/** A cursor is the `startedAt` of the last row, and with a Startup filter also its id. */
function cursorTime(cursor: string | undefined): string | undefined {
  return cursor?.split("_", 1)[0];
}

/** The rows after the cursor in the order of startupRunIds. */
function afterCursor(cursor: string): SQL {
  const time = cursorTime(cursor);
  const id = cursor.slice(cursor.indexOf("_") + 1);
  if (id === cursor) {
    return sql` AND ${workflowExecutions.startedAt} < ${time}::timestamp`;
  }
  // The first condition is for the index; a stored time can have microseconds.
  return sql` AND ${workflowExecutions.startedAt} < ${time}::timestamp + interval '1 millisecond' AND (date_trunc('milliseconds', ${workflowExecutions.startedAt}), ${workflowExecutions.id}) < (${time}::timestamp, ${id})`;
}

/** The ids of one page and the row after it, newest first. */
async function startupRunIds(
  filters: RunQueryFilters,
  scope: LogScope,
  { cursor, offset, limit }: { cursor?: string; offset: number; limit: number },
  run: QueryRunner
): Promise<string[]> {
  const order = sql`ORDER BY created DESC, id DESC`;
  const arms = startupUnion(
    filters,
    scope,
    sql`${workflowExecutions.id} AS id, date_trunc('milliseconds', ${workflowExecutions.startedAt}) AS created`,
    false,
    sql`${cursor ? afterCursor(cursor) : sql``} ${order} LIMIT ${offset + limit}`
  );
  const rows = await run((client) =>
    client.execute<{ id: string }>(
      sql`SELECT id FROM (${arms}) AS arms ${order} LIMIT ${limit} OFFSET ${offset}`
    )
  );
  return rows.map((row) => row.id);
}

/** getUnifiedRuns with a Startup filter: the ids first, then only those rows. */
async function getStartupFilteredRuns(
  scope: LogScope,
  filters: RunQueryFilters,
  options: {
    cursor?: string;
    page: number;
    pageLimit: number;
    withTotal: boolean;
  }
): ReturnType<typeof getUnifiedRuns> {
  const { cursor, pageLimit } = options;
  const { organizationId, rangeStart, rangeEnd, projectId } = scope;
  const page = Math.min(options.page, startupMaxPage(pageLimit));
  const inPlay = resolveSources(filters, projectId).workflow;
  const [found, total] = inPlay
    ? await withTimeLimit("Runs with a Startup filter", async (run) => {
        const ids = await startupRunIds(
          filters,
          scope,
          {
            cursor,
            offset: cursor ? 0 : (page - 1) * pageLimit,
            limit: pageLimit + 1,
          },
          run
        );
        const rows =
          ids.length === 0
            ? []
            : await fetchWorkflowRuns(
                organizationId,
                rangeStart,
                rangeEnd,
                {},
                undefined,
                ids.length,
                projectId,
                { ids, run }
              );
        const byId = new Map(rows.map((row) => [row.id, row]));
        return [
          ids.flatMap((id) => byId.get(id) ?? []),
          options.withTotal
            ? await getUnifiedRunsTotal(
                organizationId,
                rangeStart,
                rangeEnd,
                filters,
                projectId,
                run
              )
            : null,
        ] as const;
      })
    : [[], options.withTotal ? 0 : null];
  const pagedRuns = found.slice(0, pageLimit);
  const last = pagedRuns.at(-1);
  const cutoff = await getOrgLogRetentionCutoff(
    organizationId,
    getRetentionConfig()
  );
  return {
    runs: await attachRowInfo(organizationId, pagedRuns),
    nextCursor:
      last && found.length > pageLimit ? `${last.startedAt}_${last.id}` : null,
    total,
    page,
    pageSize: pageLimit,
    stepLogRetentionCutoff: cutoff?.toISOString() ?? null,
  };
}

/** What only the rows of the returned page are looked up for. */
async function attachRowInfo(
  organizationId: string,
  runs: UnifiedRun[]
): Promise<UnifiedRun[]> {
  return await attachBlocks(
    await attachWaitingInfo(await attachAlertsSent(organizationId, runs))
  );
}

/** A waiting run's Not before and blocks, so the table can group back-to-back ones. */
async function attachWaitingInfo(runs: UnifiedRun[]): Promise<UnifiedRun[]> {
  const waiting = await loadWaitingRunInfo(
    runs.map((run) => ({ id: run.id, skipReason: run.skipReason ?? null }))
  );
  if (waiting.size === 0) {
    return runs;
  }
  return runs.map((run) => {
    const info = waiting.get(run.id);
    return info ? { ...run, waiting: info } : run;
  });
}

/** Which block started each block run, read from its input. */
async function attachBlocks(runs: UnifiedRun[]): Promise<UnifiedRun[]> {
  const blockRunIds = runs
    .filter((run) => run.trigger === "block")
    .map((run) => run.id);
  if (blockRunIds.length === 0) {
    return runs;
  }
  const rows = await db
    .select({ id: workflowExecutions.id, input: blockRunInputSql() })
    .from(workflowExecutions)
    .where(inArray(workflowExecutions.id, blockRunIds));
  const inputs = new Map(rows.map((row) => [row.id, row.input]));
  return runs.map((run) =>
    inputs.has(run.id) ? { ...run, ...blockTriggerOf(inputs.get(run.id)) } : run
  );
}

async function fetchWorkflowRuns(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  filters: RunQueryFilters,
  cursor: string | undefined,
  limit: number,
  projectId?: string,
  /** Rows already chosen, read through the runner that chose them. */
  chosen?: { ids: string[]; run: QueryRunner }
): Promise<UnifiedRun[]> {
  // Scope to org's workflows via subquery so leftJoin still enforces org isolation
  const orgWorkflowIds = db
    .select({ id: workflows.id })
    .from(workflows)
    .where(
      and(
        eq(workflows.organizationId, organizationId),
        projectId ? eq(workflows.projectId, projectId) : undefined
      )
    );

  const conditions = [
    sql`${workflowExecutions.workflowId} IN (${orgWorkflowIds})`,
    gte(workflowExecutions.startedAt, rangeStart),
    lt(workflowExecutions.startedAt, rangeEnd),
    // A purged run leaves the listing. Its gas stays in the summary tiles and
    // the network breakdown, which count every row on purpose.
    isNull(workflowExecutions.deletedAt),
  ];

  conditions.push(
    ...workflowFilterConditions(filters, {
      organizationId,
      rangeStart,
      rangeEnd,
      projectId,
    })
  );

  if (chosen) {
    conditions.push(inArray(workflowExecutions.id, chosen.ids));
  }

  if (cursor) {
    conditions.push(lt(workflowExecutions.startedAt, new Date(cursor)));
  }

  // Restrict the gas/network aggregation to the executions this page will
  // actually return. The outer query selects the page via the same conditions
  // + order + limit, and the leftJoin to log_summary does not change which rows
  // come back - so narrowing the aggregate to those <= limit execution IDs is
  // value-identical. The prior subquery scoped only to org + window, so the
  // JSONB gas extraction ran over the whole slice on every load even though
  // only `limit` rows are returned.
  //
  // The order/limit here must match the outer query exactly, including the
  // secondary `id` key: started_at alone is not unique, so without a stable
  // tiebreaker the two independent ORDER BY ... LIMIT evaluations could select
  // different rows at the boundary and drop a boundary row's gas. `id` is a
  // unique total order, so both queries resolve ties identically.
  const pagedExecutionIds = db
    .select({ id: workflowExecutions.id })
    .from(workflowExecutions)
    .where(and(...conditions))
    .orderBy(desc(workflowExecutions.startedAt), desc(workflowExecutions.id))
    .limit(limit);

  // KEEP-470: gas + network still come from per-log aggregation (no top-level
  // column exists for them yet). Transaction hashes now come from the
  // workflow_executions.transaction_hashes column directly - it carries the
  // full ordered list (one entry per tx-producing step, including For-Each
  // iterations), already populated atomically with the status='success' flip
  // by lib/workflow/executor/logging.ts. The legacy MIN aggregate from
  // workflow_execution_logs was a workaround that picked an arbitrary single
  // hash per run; multi-tx workflows (approve+swap, fan-outs) silently lost
  // every hash but one.
  // Gas and network are read as COALESCE(denormalised column, JSONB extract).
  // The columns (migration 0117) are written by lib/workflow/executor/logging.ts
  // - network at step start, gas_used_wei at step complete - and are NULL on
  // every row written before it, so a column-only read returns no chain and no
  // gas for historical runs. scripts/backfill-exec-log-network-gas.ts fills
  // those rows; the JSONB arm is what keeps this correct while that runs, and on
  // any row it has not reached. The re-parse cost the comment above
  // fetchNetworkBreakdown records is not in play here: this subquery is already
  // restricted to one page of executions (see pagedExecutionIds above), which is
  // why it could afford the JSONB extract before this change.
  const logStepNetwork = sql`COALESCE(${workflowExecutionLogs.network}, ${logInputField("network")})`;
  // Step output is user data, so gasUsed may not be a number.
  const logStepHasGas = sql`(${workflowExecutionLogs.gasUsedWei} IS NOT NULL OR ${logOutputWei("gasUsed")} IS NOT NULL)`;
  const logStepGasWei = sql`COALESCE(${workflowExecutionLogs.gasUsedWei}, ${logOutputWei("gasUsed")})`;

  const logSummary = db
    .select({
      executionId: workflowExecutionLogs.executionId,
      gasUsedWei: sql<string>`COALESCE(SUM(${logStepGasWei}), 0)::text`.as(
        "gasUsedWei"
      ),
      // A gas-bearing step names the chain the run actually spent on, so it
      // wins; any step that named one is the fallback. Both arms only matter
      // because this subquery no longer filters on gas: it used to require
      // gasUsed IS NOT NULL, and since WHERE runs before GROUP BY, a run that
      // never reached broadcast contributed no rows, formed no group, and left
      // the join NULL - so a pre-flight failure (insufficient balance, spend
      // cap, a bad address) came back with no chain at all, even when its own
      // error named one ("Insufficient BASE balance"). A consumer of the audit
      // trail could not tell which chain a failed run was on. logging.ts writes
      // network at step start, before any such failure.
      network: sql<string | null>`COALESCE(
        MIN(CASE WHEN ${logStepHasGas} THEN ${logStepNetwork} END),
        MIN(${logStepNetwork})
      )`.as("network"),
      networks: sql<
        string[]
      >`COALESCE(ARRAY_AGG(DISTINCT ${logStepNetwork}) FILTER (WHERE ${logStepNetwork} IS NOT NULL), '{}')`.as(
        "networks"
      ),
      // The subset of `networks` that actually spent gas. The runs table needs
      // both sets and they are not the same one: the Network column wants every
      // chain the run touched, while the gas cell can only render an amount
      // when the wei it is summing landed on a single chain, since two chains'
      // native tokens do not add. Deriving the second from the first held only
      // while this subquery filtered on gas.
      gasNetworks: sql<
        string[]
      >`COALESCE(ARRAY_AGG(DISTINCT ${logStepNetwork}) FILTER (WHERE ${logStepNetwork} IS NOT NULL AND ${logStepHasGas}), '{}')`.as(
        "gasNetworks"
      ),
    })
    .from(workflowExecutionLogs)
    .where(sql`${workflowExecutionLogs.executionId} IN (${pagedExecutionIds})`)
    .groupBy(workflowExecutionLogs.executionId)
    .as("log_summary");

  // Total native gas cost sponsored per execution, from the sponsorship ledger.
  // Preferred for a single-network run because it carries the chain, so the
  // amount renders in that chain's own token; multi-network runs render as
  // "Composed" instead.
  const gasCostSummary = db
    .select({
      executionId: gasCreditUsage.executionId,
      gasCostWei:
        sql<string>`COALESCE(SUM(CAST(${gasCreditUsage.gasCostWei} AS NUMERIC)), 0)::text`.as(
          "gasCostWei"
        ),
      // The ledger records the chain of every sponsored transaction, which is
      // the only place a run's spend names a chain when the step that made it
      // logged none. Without it a ledger-only run had no chain to denominate
      // its own gas in and the cell fell back to guessing from `networks`.
      ledgerNetworks: sql<
        string[]
      >`COALESCE(ARRAY_AGG(DISTINCT ${gasCreditUsage.chainId}::text), '{}')`.as(
        "ledgerNetworks"
      ),
    })
    .from(gasCreditUsage)
    .where(sql`${gasCreditUsage.executionId} IN (${pagedExecutionIds})`)
    .groupBy(gasCreditUsage.executionId)
    .as("gas_cost_summary");

  const run = chosen?.run ?? untimed;
  const result = await run((client) =>
    client
      .select({
        id: workflowExecutions.id,
        status: workflowExecutions.status,
        startedAt: workflowExecutions.startedAt,
        completedAt: workflowExecutions.completedAt,
        duration: workflowExecutions.duration,
        workflowId: workflowExecutions.workflowId,
        workflowName: workflows.name,
        workflowDeletedAt: workflows.deletedAt,
        totalSteps: workflowExecutions.totalSteps,
        completedSteps: workflowExecutions.completedSteps,
        gasUsedWei: logSummary.gasUsedWei,
        // The run row's own total, written at terminal finalize. The rollup above
        // is the step-log sum, which empties out once retention takes the steps,
        // and the summary tiles read this column - so without it the Gas column
        // and the "Gas Spent" tile above it disagree on the same screen.
        runGasUsedWei: workflowExecutions.gasUsedWei,
        network: logSummary.network,
        networks: logSummary.networks,
        gasNetworks: logSummary.gasNetworks,
        gasCostWei: gasCostSummary.gasCostWei,
        ledgerNetworks: gasCostSummary.ledgerNetworks,
        transactionHashes: workflowExecutions.transactionHashes,
        error: workflowExecutions.error,
        errorCode: workflowExecutions.errorCode,
        errorType: workflowExecutions.errorType,
        errorCategory: workflowExecutions.errorCategory,
        refusals: skippedRefusalsSql(),
        currentNodeId: workflowExecutions.currentNodeId,
        billable: workflowExecutions.billable,
        triggerSource: workflowExecutions.triggerSource,
        triggeredByCredentialType: workflowExecutions.triggeredByCredentialType,
        sourceAt: workflowExecutions.sourceAt,
        pickedUpAt: workflowExecutions.pickedUpAt,
        executionStartedAt: workflowExecutions.executionStartedAt,
        startType: workflowExecutions.startType,
        startFallbackReason: workflowExecutions.startFallbackReason,
        lowLatencySetting: workflowExecutions.lowLatencySetting,
      })
      .from(workflowExecutions)
      .leftJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
      .leftJoin(logSummary, eq(workflowExecutions.id, logSummary.executionId))
      .leftJoin(
        gasCostSummary,
        eq(workflowExecutions.id, gasCostSummary.executionId)
      )
      .where(and(...conditions))
      // Secondary `id` key must match pagedExecutionIds above so the page and the
      // gas subquery resolve started_at ties to the same rows.
      .orderBy(desc(workflowExecutions.startedAt), desc(workflowExecutions.id))
      .limit(limit)
  );

  return result.map((row) => ({
    id: row.id,
    source: "workflow" as const,
    status: normalizeStatus(row.status, "workflow", row.errorType),
    startedAt: row.startedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    durationMs: row.duration ? Number(row.duration) : null,
    workflowId: row.workflowId,
    workflowName: row.workflowName ?? "(Deleted)",
    workflowDeleted:
      row.workflowName === null || row.workflowDeletedAt !== null,
    directType: null,
    network: row.network ?? row.ledgerNetworks?.[0] ?? null,
    networks: unionNetworks(
      row.networks,
      row.ledgerNetworks,
      row.transactionHashes
    ),
    gasNetworks: unionNetworks(
      row.gasNetworks,
      row.ledgerNetworks,
      row.transactionHashes
    ),
    gasCostWei:
      row.gasCostWei && row.gasCostWei !== "0" ? row.gasCostWei : null,
    transactionHashes: row.transactionHashes,
    gasUsedWei: firstNonZero(row.gasUsedWei, row.runGasUsedWei),
    totalSteps: row.totalSteps ? Number(row.totalSteps) : null,
    completedSteps: row.completedSteps ? Number(row.completedSteps) : null,
    // Redact on read so rows persisted before URL redaction existed do not
    // re-display provider RPC URLs.
    error: row.error === null ? null : redactSecretUrls(row.error),
    errorCode: row.errorCode ?? null,
    errorType: row.errorType ?? null,
    errorCategory: row.errorCategory ?? null,
    skipReason: skipReasonOf(row),
    refusals: row.refusals ?? null,
    // attachBlocks fills in the block, only for the rows of the returned page.
    ...runTimesOf({ ...row, blockRunInput: null }, "list"),
  }));
}

async function fetchDirectRuns(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  filters: RunQueryFilters,
  cursor: string | undefined,
  limit: number
): Promise<UnifiedRun[]> {
  const conditions = [
    eq(directExecutions.organizationId, organizationId),
    gte(directExecutions.createdAt, rangeStart),
    lt(directExecutions.createdAt, rangeEnd),
    ...directFilterConditions(filters),
  ];

  if (cursor) {
    conditions.push(lt(directExecutions.createdAt, new Date(cursor)));
  }

  const result = await db
    .select({
      id: directExecutions.id,
      status: directExecutions.status,
      createdAt: directExecutions.createdAt,
      completedAt: directExecutions.completedAt,
      type: directExecutions.type,
      network: directExecutions.network,
      transactionHash: directExecutions.transactionHash,
      gasUsedWei: directExecutions.gasUsedWei,
    })
    .from(directExecutions)
    .where(and(...conditions))
    .orderBy(desc(directExecutions.createdAt))
    .limit(limit);

  const durationOf = (row: { createdAt: Date; completedAt: Date | null }) =>
    row.completedAt
      ? row.completedAt.getTime() - row.createdAt.getTime()
      : null;

  return result.map((row) => ({
    id: row.id,
    source: "direct" as const,
    status: normalizeStatus(row.status, "direct"),
    startedAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    durationMs: durationOf(row),
    ...directRunTimes(durationOf(row)),
    workflowId: null,
    workflowName: null,
    directType: row.type as UnifiedRun["directType"],
    network: row.network,
    networks: row.network ? [row.network] : [],
    gasNetworks: row.network && row.gasUsedWei ? [row.network] : [],
    gasCostWei: row.gasUsedWei,
    // Direct executions are genuinely single-tx. Synthesize the entry so
    // consumers can render workflow + direct runs through the same array
    // shape; nodeId/nodeName carry sentinel values since direct executions
    // have no canvas node. Consumers must discriminate on `source === "direct"`
    // rather than the nodeId/nodeName literals -- a workflow node could
    // theoretically share the same id, and the sentinel is presentational.
    transactionHashes: row.transactionHash
      ? [
          {
            hash: row.transactionHash,
            nodeId: "direct",
            nodeName: "Direct execution",
            ...(row.network ? { network: row.network } : {}),
          },
        ]
      : [],
    gasUsedWei: row.gasUsedWei,
    totalSteps: null,
    completedSteps: null,
    error: null,
    errorCode: null,
    errorType: null,
    errorCategory: null,
  }));
}

async function getWorkflowRunsTotal(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  filters: RunQueryFilters,
  projectId?: string,
  run: QueryRunner = untimed
): Promise<number> {
  if (hasStartupFilter(filters)) {
    const arms = startupUnion(
      filters,
      { organizationId, rangeStart, rangeEnd, projectId },
      sql`COUNT(*) AS value`
    );
    const rows = await run((client) =>
      client.execute<{ value: string }>(
        sql`SELECT SUM(value) AS value FROM (${arms}) AS arms`
      )
    );
    return Number(rows[0]?.value) || 0;
  }
  const conditions = [
    eq(workflows.organizationId, organizationId),
    gte(workflowExecutions.startedAt, rangeStart),
    lt(workflowExecutions.startedAt, rangeEnd),
    // Must match fetchWorkflowRuns: a total that counts rows the listing drops
    // leaves the last page short and the cursor pointing at nothing.
    // Index-only via idx_workflow_executions_workflow_started_live (0171).
    isNull(workflowExecutions.deletedAt),
  ];
  if (projectId) {
    conditions.push(eq(workflows.projectId, projectId));
  }
  conditions.push(
    ...workflowFilterConditions(filters, {
      organizationId,
      rangeStart,
      rangeEnd,
      projectId,
    })
  );
  const result = await run((client) =>
    client
      .select({ count: count() })
      .from(workflowExecutions)
      .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
      .where(and(...conditions))
  );
  return Number(result[0]?.count) || 0;
}

async function getDirectRunsTotal(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  filters: RunQueryFilters,
  run: QueryRunner
): Promise<number> {
  const conditions = [
    eq(directExecutions.organizationId, organizationId),
    gte(directExecutions.createdAt, rangeStart),
    lt(directExecutions.createdAt, rangeEnd),
    ...directFilterConditions(filters),
  ];
  const result = await run((client) =>
    client
      .select({ count: count() })
      .from(directExecutions)
      .where(and(...conditions))
  );
  return Number(result[0]?.count) || 0;
}

/**
 * The normalized status of a workflow row, expressed in SQL. Mirrors
 * normalizeStatus so a grouped count and a listed row never disagree about
 * which bucket a run belongs to.
 */
const workflowNormalizedStatus = sql<string>`CASE
  WHEN ${workflowExecutions.status} = 'phantom' THEN 'pending'
  WHEN ${workflowExecutions.status} = 'unconfirmed' THEN 'running'
  ELSE coalesce(${failureStatusSql(workflowExecutions)}, ${workflowExecutions.status})
END`;

const directNormalizedStatus = sql<string>`CASE
  WHEN ${directExecutions.status} = 'completed' THEN 'success'
  WHEN ${directExecutions.status} = 'failed' THEN 'error'
  WHEN ${directExecutions.status} = 'unconfirmed' THEN 'running'
  ELSE ${directExecutions.status}
END`;

/**
 * Run counts per normalized status, for the counts beside each option in the
 * status filter. Every other filter applies; the status filter itself does not,
 * so a count says how many runs ticking that status would bring in.
 */
export function getRunFacets(
  organizationId: string,
  range: TimeRange,
  options: RunQueryFilters & {
    customStart?: string;
    customEnd?: string;
    projectId?: string;
    /** Which counts to compute; only status is cheap enough to poll for. */
    dimensions?: FacetDimension[];
  } = {}
): Promise<RunFacets> {
  const { customStart, customEnd, projectId, dimensions, ...filters } = options;
  const wanted = new Set<FacetDimension>(dimensions ?? ["status"]);
  const compute = () =>
    computeRunFacets(
      organizationId,
      range,
      filters,
      wanted,
      customStart,
      customEnd,
      projectId
    );
  // Only the unfiltered facets are hot enough to cache; a filtered combination
  // is effectively single-use and would grow the key space for no hit rate.
  if (!isCacheableRange(range, customStart, customEnd) || hasFilters(filters)) {
    return compute();
  }
  return cachedAnalytics(
    analyticsCacheKey("facets", [
      organizationId,
      range,
      projectId,
      [...wanted].sort().join("+"),
    ]),
    compute
  );
}

/**
 * Every field of the filters counts, statuses too: the cache key names none of
 * them, so filtered counts must not be stored as the unfiltered ones.
 */
export function hasFilters(filters: RunQueryFilters): boolean {
  return Object.values(filters).some((value) => {
    if (typeof value === "string") {
      return value.trim() !== "";
    }
    return Array.isArray(value)
      ? value.length > 0
      : value !== undefined && value !== false;
  });
}

function computeRunFacets(
  ...args: [
    organizationId: string,
    range: TimeRange,
    filters: RunQueryFilters,
    dimensions: Set<FacetDimension>,
    customStart?: string,
    customEnd?: string,
    projectId?: string,
  ]
): Promise<RunFacets> {
  const [, , filters, dimensions] = args;
  return hasStartupFilter(filters) || dimensions.has("startup")
    ? withTimeLimit("Startup filter counts", (run) =>
        loadRunFacets(run, ...args)
      )
    : loadRunFacets(untimed, ...args);
}

/** Runs per latency, whatever latency and time the Startup filter has chosen. */
async function computeStartupFacets(
  scope: LogScope,
  filters: RunQueryFilters,
  run: QueryRunner
): Promise<Pick<RunFacets, "startTypeCounts" | "lowLatencyMissedCount">> {
  const rows = await run((client) =>
    client.execute<{ latency: string | null; value: string; missed: string }>(
      sql`SELECT latency, COUNT(*) AS value, COUNT(*) FILTER (WHERE missed) AS missed
            FROM (${startupLatencyRows(otherFiltersSql(filters, scope), new Date())}) AS arms
           GROUP BY latency`
    )
  );
  const startTypeCounts: RunFacets["startTypeCounts"] = {};
  let lowLatencyMissedCount = 0;
  for (const row of rows) {
    const type = readStartType(row.latency);
    if (type) {
      startTypeCounts[type] = Number(row.value);
      lowLatencyMissedCount += Number(row.missed);
    }
  }
  return { startTypeCounts, lowLatencyMissedCount };
}

async function workflowStatusCounts(
  scope: LogScope,
  filters: RunQueryFilters,
  run: QueryRunner
): Promise<{ status: string; value: number | string }[]> {
  if (hasStartupFilter(filters)) {
    const arms = startupUnion(
      filters,
      scope,
      sql`${workflowNormalizedStatus} AS status`,
      true
    );
    return await run((client) =>
      client.execute<{ status: string; value: string }>(
        sql`SELECT status, COUNT(*) AS value FROM (${arms}) AS arms GROUP BY status`
      )
    );
  }
  const { organizationId, projectId, rangeStart, rangeEnd } = scope;
  return await run((client) =>
    client
      .select({ status: workflowNormalizedStatus, value: count() })
      .from(workflowExecutions)
      .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
      .where(
        and(
          eq(workflows.organizationId, organizationId),
          projectId ? eq(workflows.projectId, projectId) : undefined,
          gte(workflowExecutions.startedAt, rangeStart),
          lt(workflowExecutions.startedAt, rangeEnd),
          // Index-only via idx_workflow_executions_workflow_started_live (0171),
          // which carries status and error_type for the CASE above.
          isNull(workflowExecutions.deletedAt),
          ...workflowFilterConditions(filters, scope, true)
        )
      )
      // Group by the select ordinal: the CASE carries a bound parameter, and
      // repeating the expression here would bind a second placeholder that
      // Postgres does not recognise as the same expression.
      .groupBy(sql`1`)
  );
}

async function loadRunFacets(
  run: QueryRunner,
  organizationId: string,
  range: TimeRange,
  filters: RunQueryFilters,
  dimensions: Set<FacetDimension>,
  customStart?: string,
  customEnd?: string,
  projectId?: string
): Promise<RunFacets> {
  const rangeStart = getTimeRangeStart(range, customStart);
  const rangeEnd = getTimeRangeEnd(customEnd);
  const wanted = resolveSources(filters, projectId);

  // Both of these read the step logs, the table that took prod down when the
  // run filters walked it too eagerly, so neither is computed unless asked for.
  const [networkCounts, gasCounts, rpcFacets, startupFacets] =
    await Promise.all([
      dimensions.has("network")
        ? computeNetworkFacets(
            organizationId,
            rangeStart,
            rangeEnd,
            filters,
            projectId,
            run
          )
        : {},
      dimensions.has("gas")
        ? computeGasFacets(
            organizationId,
            rangeStart,
            rangeEnd,
            filters,
            projectId,
            run
          )
        : {},
      dimensions.has("rpc")
        ? computeRpcEndpointFacets(
            organizationId,
            rangeStart,
            rangeEnd,
            filters,
            projectId,
            run
          )
        : { rpcEndpointCounts: {}, rpcConfigNames: {} },
      dimensions.has("startup") && wanted.workflow
        ? computeStartupFacets(
            { organizationId, rangeStart, rangeEnd, projectId },
            filters,
            run
          )
        : { startTypeCounts: {}, lowLatencyMissedCount: 0 },
    ]);

  const workflowRows =
    wanted.workflow && dimensions.has("status")
      ? await workflowStatusCounts(
          { organizationId, rangeStart, rangeEnd, projectId },
          filters,
          run
        )
      : [];

  const directRows =
    wanted.direct && dimensions.has("status")
      ? await run((client) =>
          client
            .select({ status: directNormalizedStatus, value: count() })
            .from(directExecutions)
            .where(
              and(
                eq(directExecutions.organizationId, organizationId),
                gte(directExecutions.createdAt, rangeStart),
                lt(directExecutions.createdAt, rangeEnd),
                ...directFilterConditions(filters, true)
              )
            )
            .groupBy(sql`1`)
        )
      : [];

  const statusCounts: StatusFacets = {};
  for (const row of [...workflowRows, ...directRows]) {
    const status = row.status as NormalizedStatus;
    statusCounts[status] =
      (statusCounts[status] ?? 0) + (Number(row.value) || 0);
  }
  return {
    statusCounts,
    networkCounts,
    gasCounts,
    ...rpcFacets,
    ...startupFacets,
  };
}

/**
 * Runs per endpoint that served any of their steps, keyed by origin and by
 * config, with the names of the configs that still exist.
 */
async function computeRpcEndpointFacets(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  filters: RunQueryFilters,
  projectId?: string,
  run: QueryRunner = untimed
): Promise<Pick<RunFacets, "rpcEndpointCounts" | "rpcConfigNames">> {
  const wanted = resolveSources(filters, projectId);
  const withoutEndpoints: RunQueryFilters = {
    ...filters,
    rpcEndpoints: undefined,
  };

  // One probe of idx_exec_logs_rpc_execution per run, answered from the index
  // alone. The config arm's NULL group is the platform steps.
  const workflowRows = wanted.workflow
    ? (
        await run((client) =>
          client.execute<{ endpoint: string | null; value: string }>(sql`
          SELECT COALESCE(${workflowExecutionLogs.rpcOrigin}, ${workflowExecutionLogs.rpcConfigId}) AS endpoint,
                 COUNT(DISTINCT ${workflowExecutions.id}) AS value
            FROM ${workflowExecutions}
            JOIN ${workflows} ON ${workflows.id} = ${workflowExecutions.workflowId}
            JOIN ${workflowExecutionLogs}
              ON ${workflowExecutionLogs.executionId} = ${workflowExecutions.id}
             AND ${workflowExecutionLogs.rpcOrigin} IS NOT NULL
           WHERE ${and(
             eq(workflows.organizationId, organizationId),
             projectId ? eq(workflows.projectId, projectId) : undefined,
             gte(workflowExecutions.startedAt, rangeStart),
             lt(workflowExecutions.startedAt, rangeEnd),
             isNull(workflowExecutions.deletedAt),
             ...workflowFilterConditions(withoutEndpoints, {
               organizationId,
               rangeStart,
               rangeEnd,
               projectId,
             })
           )}
           GROUP BY GROUPING SETS (
             (${workflowExecutionLogs.rpcOrigin}),
             (${workflowExecutionLogs.rpcConfigId})
           )
        `)
        )
      ).flatMap((row) =>
        row.endpoint
          ? [{ endpoint: row.endpoint, value: Number(row.value) }]
          : []
      )
    : [];

  // A direct execution has one origin and at most one config, so each row
  // counts once under each.
  const directRows = wanted.direct
    ? (
        await run((client) =>
          client
            .select({
              origin: directExecutions.rpcOrigin,
              configId: directExecutions.rpcConfigId,
              value: count(),
            })
            .from(directExecutions)
            .where(
              and(
                eq(directExecutions.organizationId, organizationId),
                gte(directExecutions.createdAt, rangeStart),
                lt(directExecutions.createdAt, rangeEnd),
                isNotNull(directExecutions.rpcOrigin),
                ...directFilterConditions(withoutEndpoints)
              )
            )
            .groupBy(directExecutions.rpcOrigin, directExecutions.rpcConfigId)
        )
      ).flatMap((row) =>
        [row.origin, row.configId].flatMap((endpoint) =>
          endpoint ? [{ endpoint, value: Number(row.value) }] : []
        )
      )
    : [];

  const rpcEndpointCounts: Record<string, number> = {};
  for (const row of [...workflowRows, ...directRows]) {
    rpcEndpointCounts[row.endpoint] =
      (rpcEndpointCounts[row.endpoint] ?? 0) + (Number(row.value) || 0);
  }

  const names = await run((client) =>
    rpcConfigNamesOf(
      organizationId,
      Object.keys(rpcEndpointCounts).filter(
        (endpoint) => !RPC_ORIGINS.has(endpoint)
      ),
      client
    )
  );
  return { rpcEndpointCounts, rpcConfigNames: Object.fromEntries(names) };
}

/**
 * Distinct chains the window's runs touched, counted per run rather than per
 * step. Deliberately not the gas breakdown: that one only counts steps that
 * spent gas, so a chain the org only reads on - or one whose gas was never
 * recorded - never appeared as an option to filter by.
 */
async function computeNetworkFacets(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  filters: RunQueryFilters,
  projectId?: string,
  run: QueryRunner = untimed
): Promise<Record<string, number>> {
  const wanted = resolveSources(filters, projectId);
  const withoutNetworks: RunQueryFilters = { ...filters, networks: undefined };

  // Driven from the run row rather than from the step logs, with each run's
  // chains gathered in a lateral that unions both sources. Counting off the
  // logs alone dropped a run's contribution the moment retention took its
  // steps, even though the run had really transacted on that chain. The UNION
  // de-duplicates per run, so a chain named by both sources still counts once.
  const workflowRows = wanted.workflow
    ? (
        await run((client) =>
          client.execute<{ network: string | null; value: string }>(sql`
          SELECT net.network AS network,
                 COUNT(DISTINCT ${workflowExecutions.id}) AS value
            FROM ${workflowExecutions}
            JOIN ${workflows} ON ${workflows.id} = ${workflowExecutions.workflowId}
            CROSS JOIN LATERAL (
              SELECT DISTINCT chain AS network FROM (
                SELECT ${stepNetwork} AS chain
                  FROM ${workflowExecutionLogs}
                 WHERE ${workflowExecutionLogs.executionId} = ${workflowExecutions.id}
                UNION
                SELECT entry->>'network' AS chain
                  FROM jsonb_array_elements(${workflowExecutions.transactionHashes}) AS entry
              ) sources
              WHERE chain IS NOT NULL
            ) AS net
           WHERE ${and(
             eq(workflows.organizationId, organizationId),
             projectId ? eq(workflows.projectId, projectId) : undefined,
             gte(workflowExecutions.startedAt, rangeStart),
             lt(workflowExecutions.startedAt, rangeEnd),
             isNull(workflowExecutions.deletedAt),
             ...workflowFilterConditions(withoutNetworks, {
               organizationId,
               rangeStart,
               rangeEnd,
               projectId,
             })
           )}
           GROUP BY net.network
        `)
        )
      ).map((row) => ({ network: row.network, value: Number(row.value) }))
    : [];

  const directRows = wanted.direct
    ? await run((client) =>
        client
          .select({ network: directExecutions.network, value: count() })
          .from(directExecutions)
          .where(
            and(
              eq(directExecutions.organizationId, organizationId),
              gte(directExecutions.createdAt, rangeStart),
              lt(directExecutions.createdAt, rangeEnd),
              isNotNull(directExecutions.network),
              ...directFilterConditions(withoutNetworks)
            )
          )
          .groupBy(directExecutions.network)
      )
    : [];

  const counts: Record<string, number> = {};
  for (const row of [...workflowRows, ...directRows]) {
    if (!row.network) {
      continue;
    }
    counts[row.network] = (counts[row.network] ?? 0) + (Number(row.value) || 0);
  }
  return counts;
}

/**
 * How many runs sit in each gas bucket. Counted one bucket at a time because
 * sponsored and wallet overlap, so a single grouped pass cannot express them.
 */
async function computeGasFacets(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  filters: RunQueryFilters,
  projectId?: string,
  run: QueryRunner = untimed
): Promise<Partial<Record<GasSpend, number>>> {
  const withoutGas: RunQueryFilters = { ...filters, gas: undefined };
  const values: GasSpend[] = ["sponsored", "wallet", "free"];

  const totals = await Promise.all(
    values.map((value) =>
      getUnifiedRunsTotal(
        organizationId,
        rangeStart,
        rangeEnd,
        { ...withoutGas, gas: [value] },
        projectId,
        run
      )
    )
  );

  const counts: Partial<Record<GasSpend, number>> = {};
  for (const [index, value] of values.entries()) {
    counts[value] = totals[index];
  }
  return counts;
}

async function getUnifiedRunsTotal(
  organizationId: string,
  rangeStart: Date,
  rangeEnd: Date,
  filters: RunQueryFilters,
  projectId?: string,
  run: QueryRunner = untimed
): Promise<number> {
  const wanted = resolveSources(filters, projectId);

  // Run both count queries in parallel
  const [workflowTotal, directTotal] = await Promise.all([
    wanted.workflow
      ? getWorkflowRunsTotal(
          organizationId,
          rangeStart,
          rangeEnd,
          filters,
          projectId,
          run
        )
      : 0,
    wanted.direct
      ? getDirectRunsTotal(organizationId, rangeStart, rangeEnd, filters, run)
      : 0,
  ]);

  return workflowTotal + directTotal;
}

// Redact on read so rows persisted before URL redaction existed do not
// re-display provider RPC URLs. web3 step errors only ever contain provider
// URLs, so drop every URL there; other steps may legitimately reference
// user-owned URLs.
function redactStepLogError(
  error: string | null,
  nodeType: string
): string | null {
  if (error === null) {
    return null;
  }
  return nodeType.startsWith("web3/")
    ? redactAllUrls(error)
    : redactSecretUrls(error);
}

/**
 * Fetch step-level logs for a workflow execution.
 */
export async function getStepLogs(
  executionId: string,
  organizationId: string
): Promise<StepLog[]> {
  // `triggerGasUsed` is the last arm on purpose: it is the fee on the
  // transaction that fired an on-chain trigger, which the keeper did not send.
  // It is deliberately absent from `gasUsed` so no rollup counts it as the
  // organization's spend, and is read here only so the trigger's own row shows
  // what that transaction cost. See lib/workflow/nodes/trigger-gas.
  const stepOwnGasWei = sql`COALESCE(
    ${workflowExecutionLogs.gasUsedWei},
    ${logOutputWei("gasUsed")},
    ${logOutputWei("triggerGasUsed")}
  )`;

  const result = await db
    .select({
      id: workflowExecutionLogs.id,
      nodeId: workflowExecutionLogs.nodeId,
      nodeName: workflowExecutionLogs.nodeName,
      nodeType: workflowExecutionLogs.nodeType,
      status: workflowExecutionLogs.status,
      startedAt: workflowExecutionLogs.startedAt,
      completedAt: workflowExecutionLogs.completedAt,
      duration: workflowExecutionLogs.duration,
      error: workflowExecutionLogs.error,
      iterationIndex: workflowExecutionLogs.iterationIndex,
      forEachNodeId: workflowExecutionLogs.forEachNodeId,
      // Only these two: the input can hold the whole list of the loop.
      forEachSettings: sql<unknown>`CASE WHEN ${workflowExecutionLogs.nodeType} = 'For Each' THEN jsonb_build_object('concurrency', ${workflowExecutionLogs.input}->'concurrency', 'concurrencyLimit', ${workflowExecutionLogs.input}->'concurrencyLimit') END`,
      network: sql<string | null>`${stepNetwork}`,
      // Native gas cost this step's transaction incurred, preferring the
      // sponsorship ledger and falling back to what the step itself reported.
      // The ledger covers only transactions KeeperHub paid for, so reading it
      // alone left every directly-paid write showing no gas at all, even though
      // its own receipt recorded the cost and the run total already counted it.
      // The ledger is still matched by (execution, chain) rather than tx hash,
      // so a run with multiple writes on one chain shows that chain's combined
      // total on each of them; correct for the common one-tx-per-chain case.
      sponsoredGasWei: sql<string | null>`(
        SELECT SUM(CAST(${gasCreditUsage.gasCostWei} AS NUMERIC))::text
        FROM ${gasCreditUsage}
        WHERE ${gasCreditUsage.executionId} = ${workflowExecutionLogs.executionId}
        AND ${gasCreditUsage.chainId}::text = ${stepNetwork}
      )`,
      stepGasWei: sql<string | null>`${stepOwnGasWei}::text`,
      rpcOrigin: workflowExecutionLogs.rpcOrigin,
      rpcConfigId: workflowExecutionLogs.rpcConfigId,
      rpcFailedOver: workflowExecutionLogs.rpcFailedOver,
      rpcEndpoints: workflowExecutionLogs.rpcEndpoints,
    })
    .from(workflowExecutionLogs)
    .innerJoin(
      workflowExecutions,
      eq(workflowExecutionLogs.executionId, workflowExecutions.id)
    )
    .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
    .where(
      and(
        eq(workflowExecutionLogs.executionId, executionId),
        eq(workflows.organizationId, organizationId),
        // Purged steps stay in the table for the gas aggregates, but this is
        // the run detail a user reads, so it shows what they kept.
        executionLogNotDeleted()
      )
    )
    .orderBy(workflowExecutionLogs.startedAt);

  // A removed config leaves the step attributed with no name to show.
  const configNames = await rpcConfigNamesOf(
    organizationId,
    rpcStepConfigIds(result)
  );

  return result.map((row) => ({
    id: row.id,
    nodeId: row.nodeId,
    nodeName: row.nodeName,
    nodeType: row.nodeType,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    durationMs: row.duration ? Number(row.duration) : null,
    error: redactStepLogError(row.error, row.nodeType),
    iterationIndex: row.iterationIndex,
    forEachNodeId: row.forEachNodeId,
    canRunAtOnce: canRunAtOnce(row.forEachSettings),
    network: row.network,
    gasCostWei: row.sponsoredGasWei ?? row.stepGasWei,
    // Only ledger-backed gas is sponsored; a step's own receipt means the
    // organization's wallet paid for it.
    sponsored: row.sponsoredGasWei !== null,
    rpcOrigin: row.rpcOrigin,
    rpcConfigId: row.rpcConfigId,
    rpcConfigName: row.rpcConfigId
      ? (configNames.get(row.rpcConfigId) ?? null)
      : null,
    rpcFailedOver: row.rpcFailedOver === true,
    rpcEndpoints: namedRpcEndpoints(row.rpcEndpoints, configNames),
  }));
}

/**
 * Get the spend cap and daily usage for an organization.
 */
export async function getSpendCapData(organizationId: string): Promise<{
  dailyCapWei: string | null;
  dailyUsedWei: string;
  dailySolanaCapLamports: string | null;
  dailySolanaUsedLamports: string;
  effectiveDailyCapWei: string;
  effectiveDailySolanaCapLamports: string;
  usingDefaultDailyCap: boolean;
  usingDefaultDailySolanaCap: boolean;
}> {
  // Mirror spending-cap enforcement exactly: the notional VALUE moved per org
  // per day, summed across BOTH stores (direct executions AND the workflow/
  // protocol value ledger, with the same stale-window aging), against the org's
  // daily value cap. Using the shared SUM keeps the gauge honest -- it shows the
  // same number enforcement checks, so workflow spend counts too.
  // Solana is reported alongside as its own pair: its cap and usage are
  // lamports-denominated and enforced against a separate column, so folding
  // them into the wei figures would misreport both gauges.
  const [capResult, dailyUsedWei, dailySolanaUsedLamports] = await Promise.all([
    db
      .select({
        dailyValueCapWei: organizationSpendCaps.dailyValueCapWei,
        dailySolanaValueCapLamports:
          organizationSpendCaps.dailySolanaValueCapLamports,
      })
      .from(organizationSpendCaps)
      .where(eq(organizationSpendCaps.organizationId, organizationId))
      .limit(1),
    sumOrgValueTodayWei(db, organizationId),
    sumOrgSolanaValueTodayLamports(db, organizationId),
  ]);

  // The configured columns are reported as-is (null means "this org set
  // nothing"), alongside the figure enforcement will actually use. Without the
  // effective pair, an unconfigured org -- and the get_spending_limits MCP tool
  // an agent asks before planning a transfer -- would be told there is no cap
  // while the platform default is quietly denying requests.
  const configuredWei = capResult[0]?.dailyValueCapWei ?? null;
  const configuredLamports = capResult[0]?.dailySolanaValueCapLamports ?? null;

  return {
    dailyCapWei: configuredWei,
    dailyUsedWei: dailyUsedWei.toString(),
    dailySolanaCapLamports: configuredLamports,
    dailySolanaUsedLamports: dailySolanaUsedLamports.toString(),
    effectiveDailyCapWei: configuredWei ?? getDefaultDailyValueCapWei(),
    effectiveDailySolanaCapLamports:
      configuredLamports ?? getDefaultDailySolanaValueCapLamports(),
    usingDefaultDailyCap: configuredWei === null,
    usingDefaultDailySolanaCap: configuredLamports === null,
  };
}

/**
 * Get a lightweight checksum for SSE change detection.
 * Returns max timestamps + active count so we know when to push updates.
 *
 * `rangeStart` is the lower bound of the window the stream is watching. A run
 * that started before the window cannot change what that window summarises, so
 * bounding by it is exact rather than an approximation.
 *
 * The run-side MAX is a lateral per workflow, not a plain aggregate over the
 * join, because the two plan nothing alike. An aggregate over the join has to
 * read every row it might be the maximum of; the lateral lets the planner turn
 * each workflow into an index-only scan with LIMIT 1. Measured on the busiest
 * organization over 30 days: 424 ms and 152,914 buffers unbounded, 120 ms and
 * 78,496 bounded, 2 ms and 1,189 as the lateral. This runs every poll interval
 * for every connected viewer, only to answer "has anything changed", so the
 * difference is what it costs to have the dashboard open.
 *
 * The active-run count is deliberately left unbounded: the summary's activeRuns
 * is unbounded too, and the two have to agree.
 */
export async function getAnalyticsChecksum(
  organizationId: string,
  rangeStart: Date
): Promise<string> {
  // Bound as ISO text for the same reason the step-log scan is: a raw template
  // has no column to map a Date through, the way the comparison helpers do.
  const from = rangeStart.toISOString();

  const [wfMax, deMax, activeCount] = await Promise.all([
    db
      .execute<{ max_started: string }>(
        sql`
    SELECT COALESCE(MAX(latest.started_at), '1970-01-01')::text AS max_started
      FROM ${workflows} AS scoped_wf
      CROSS JOIN LATERAL (
        SELECT MAX(${workflowExecutions.startedAt}) AS started_at
          FROM ${workflowExecutions}
         WHERE ${workflowExecutions.workflowId} = scoped_wf.id
           AND ${workflowExecutions.startedAt} >= ${from}
      ) AS latest
     WHERE scoped_wf.organization_id = ${organizationId}`
      )
      .then((r) => r[0]?.max_started ?? ""),
    db
      .select({
        maxCreated: sql<string>`COALESCE(MAX(${directExecutions.createdAt}), '1970-01-01')::text`,
      })
      .from(directExecutions)
      .where(
        and(
          eq(directExecutions.organizationId, organizationId),
          gte(directExecutions.createdAt, rangeStart)
        )
      )
      .then((r) => r[0]?.maxCreated ?? ""),
    db
      .select({ count: count() })
      .from(workflowExecutions)
      .innerJoin(workflows, eq(workflowExecutions.workflowId, workflows.id))
      .where(
        and(
          eq(workflows.organizationId, organizationId),
          sql`${workflowExecutions.status} IN ('pending', 'running')`
        )
      )
      .then((r) => Number(r[0]?.count) || 0),
  ]);

  return `${wfMax}|${deMax}|${activeCount}`;
}
