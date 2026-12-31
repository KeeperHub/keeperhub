/**
 * Prometheus Metrics Collector
 *
 * Exports metrics in Prometheus format for scraping.
 * Uses prom-client library for metric types and registry.
 */

import "server-only";

import {
  Counter,
  collectDefaultMetrics,
  Gauge,
  Histogram,
  Registry,
} from "prom-client";
import type { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import type { ErrorStatus } from "@/lib/errors/execution-status";
import { ErrorCategory, logSystemWarn, logWarn } from "@/lib/logging";
import type { NA_ERROR_TYPE } from "@/lib/metrics/metric-constants";
import {
  type ErrorContext,
  type MetricLabels,
  type MetricsCollector,
  TRIGGER_TYPES,
} from "../types";

// Use global singletons to prevent duplicate registration during hot reload
// This is safe because each pod has its own Node.js process
const globalForProm = globalThis as unknown as {
  dbRegistry: Registry | undefined;
  apiRegistry: Registry | undefined;
};

// Two registries: DB-sourced gauges (identical across pods) and API-process metrics (per-pod)
const dbRegistry = globalForProm.dbRegistry ?? new Registry();
globalForProm.dbRegistry = dbRegistry;

const apiRegistry = globalForProm.apiRegistry ?? new Registry();
globalForProm.apiRegistry = apiRegistry;

// Pre-defined label names for each metric
const _WORKFLOW_LABELS = [
  "workflow_id",
  "execution_id",
  "trigger_type",
  "status",
];
const _STEP_LABELS = ["execution_id", "step_type", "status"];
const _API_LABELS = ["endpoint", "status_code", "status"];
const WEBHOOK_LABELS = ["status_code", "status"];
const PLUGIN_LABELS = ["plugin_name", "action_name", "status"];
const _ERROR_LABELS = ["error_type", "plugin_name", "action_name", "service"];
const DB_LABELS = ["query_type", "threshold"];
const POOL_LABELS = ["active", "max"];

/**
 * Helper to get or create a metric (handles hot reload gracefully)
 */
function getOrCreateHistogram(
  registry: Registry,
  name: string,
  help: string,
  labelNames: string[],
  buckets: number[]
): Histogram {
  const existing = registry.getSingleMetric(name);
  if (existing) {
    return existing as Histogram;
  }
  return new Histogram({
    name,
    help,
    labelNames,
    buckets,
    registers: [registry],
  });
}

function getOrCreateCounter(
  registry: Registry,
  name: string,
  help: string,
  labelNames: string[]
): Counter {
  const existing = registry.getSingleMetric(name);
  if (existing) {
    return existing as Counter;
  }
  return new Counter({ name, help, labelNames, registers: [registry] });
}

function getOrCreateGauge(
  registry: Registry,
  name: string,
  help: string,
  labelNames: string[]
): Gauge {
  const existing = registry.getSingleMetric(name);
  if (existing) {
    return existing as Gauge;
  }
  return new Gauge({ name, help, labelNames, registers: [registry] });
}

// DB-sourced workflow metrics → dbRegistry (identical across pods, scrape one)
// Workflow runner jobs exit before Prometheus can scrape - data must come from DB.
//
// All metrics are GAUGES (point-in-time snapshots). Use max() aggregation across pods.
// For rate/delta queries, use PromQL delta() function: max(delta(metric[1h]))

// Workflow execution counts by status, org_slug, and error_type. Personal/
// anonymous workflows are emitted under org_slug="_anonymous" so the sum
// across org_slug for a given status equals the global per-status total.
//
// error_type label values:
//   "user"     - errored execution caused by user input/config
//   "system"   - errored execution caused by KeeperHub system/infrastructure
//   "external" - errored execution caused by a third-party dependency the
//                workflow calls (HTTP/RPC/webhook transport failure)
//   "provider" - errored execution caused by a provider KeeperHub runs on
//                (managed RPC, wallet custody, gas sponsorship)
//   "unknown"  - errored row predating classification (NULL in DB)
//   "na"       - non-error status (success/running/pending/cancelled)
//
// PromQL queries that do not filter on error_type continue to work — Prometheus
// auto-aggregates across all label values when a label is unconstrained. The
// label unlocks platform-side SLI queries (filter error_type=~"system|provider") and
// managed-client end-to-end SLI panels that need to separate system vs user
// failures. Sourced from the DB scan via projection of the existing
// `workflow_executions.error_type` column, so this metric stays
// authoritative even when short-lived workflow runner processes exit before
// Prometheus can scrape their in-memory counters.
const workflowExecutionsTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_executions_total",
  "Workflow executions by status, broken down by org_slug and error_type (rolling 30-day window)",
  ["status", "org_slug", "error_type"]
);

// TECH-48: per-workflow error counts for managed orgs over a ROLLING 1-HOUR
// window, DB-sourced so the series is authoritative regardless of which
// finalization path wrote the error row. Replaces the per-pod
// `keeperhub_workflow_execution_errors_by_workflow_total` counter, which was
// only incremented on the kickoff/reaper/MCP paths and so returned no data in
// prod for normal workflow failures.
//
// Value = executions that errored in the last hour, per workflow (see
// getWorkflowErrorsByWorkflowFromDb). The managed-client alert reads this gauge
// DIRECTLY as its numerator — no offset/delta. The earlier all-time-cumulative
// variant forced the alert into `value(now) - value(offset 1h)`, which (a) was
// fragile when the gauge gapped and (b) made the query scan every error row
// ever and trip the 8s metrics statement_timeout, so the gauge flapped. The
// 1h window keeps the query an index range scan that never times out.
//
// No `_total` suffix: that suffix on a poll-driven gauge is the trap KEEP-545
// documents below. Cardinality is bounded by scoping to managed orgs and the
// 1h window: only managed workflows that errored in the last hour emit a series.
const workflowErrorsByWorkflow = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_errors_by_workflow",
  "Workflow executions that errored in the last hour, by workflow_id for managed orgs, by org_slug and error_type",
  ["workflow_id", "org_slug", "error_type"]
);

// TECH-6544: errored executions in the last hour, PLATFORM-WIDE, grouped by
// (error_category, error_type). Keyed on error_category so the infra P3 alert
// dedups system errors by *cause* — one series per failure mode — rather than
// fanning a single root cause out into one series per affected workflow/org.
// System faults are org-agnostic, so there is intentionally no org_slug label;
// dropping it (and workflow_id) pins cardinality to ~categories * ~types
// regardless of customer count. 1h-window, DB-sourced (see
// getSystemErrorsByCategoryFromDb). Value = executions that errored in the last
// hour per (error_category, error_type); the alert reads it directly.
const systemErrorsByCategory = getOrCreateGauge(
  dbRegistry,
  "keeperhub_system_errors_by_category",
  "Workflow executions that errored in the last hour, platform-wide, by error_category and error_type (system errors are org-agnostic; no org_slug label to keep cardinality fixed)",
  ["error_category", "error_type"]
);

// KEEP-855: seconds since the most recent execution reached a terminal state
// (non-NULL completed_at), across all trigger types and chains. Powers the fast
// "zero finished executions" alert: it sits well under a minute under normal
// load and climbs without bound if the whole pipeline stops finishing work.
// DB-sourced (see getLastFinishedExecutionAgeSecondsFromDb) so it is correct no
// matter which short-lived pod finalized the execution. No labels - this is a
// single global freshness signal. No `_total` suffix: it is a gauge, not a
// counter (see the KEEP-545 note below).
const workflowExecutionsFinishedAgeSeconds = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_executions_finished_age_seconds",
  "Seconds since the most recent workflow execution reached a terminal state (success/error/cancelled), across all trigger types and chains",
  []
);

// Executions parked in `unconfirmed`: broadcast, but the receipt could not be
// read at finalize time. Only the execution-reconciler CronJob settles them, so
// a value that climbs and never comes down means the reconciler is not running
// or cannot reach the chain. DB-sourced (see getUnconfirmedExecutionCountsFromDb)
// and labeled by which table the rows live in.
const executionsUnconfirmed = getOrCreateGauge(
  dbRegistry,
  "keeperhub_executions_unconfirmed",
  "Executions currently in the unconfirmed state (transaction broadcast, receipt not yet readable), by kind (workflow or direct)",
  ["kind"]
);

// KEEP-1042: how far back the step-log table reaches, and how much disk the
// execution tables hold. Both prod failures this job exists to prevent were
// size-driven -- the volume alarm on 2026-09-01 and the CPU saturation on
// 2026-09-02, where analytics de-TOASTed jsonb out of a table nothing pruned.
// DB-sourced (see getExecutionRetentionStatsFromDb) so one collector reports
// them rather than every pod.
const executionLogOldestAgeSeconds = getOrCreateGauge(
  dbRegistry,
  "keeperhub_execution_log_oldest_age_seconds",
  "Age in seconds of the oldest row in workflow_execution_logs",
  []
);

const executionTableBytes = getOrCreateGauge(
  dbRegistry,
  "keeperhub_execution_table_bytes",
  "Total on-disk size (heap, indexes and TOAST) of an execution table, by table",
  ["table"]
);

// pending_transactions rows still in `pending` between 15 minutes and 24 hours
// after submission, by chain. An unreferenced same-nonce fee-escalation path
// was deleted from lib/web3/gas-strategy.ts; nothing bumps a stuck transaction
// automatically, so this gauge is the whole response - it makes a backlog page
// a human instead of failing silently. The 24-hour ceiling is what lets it
// recover: see getStuckPendingTransactionCountsFromDb. DB-sourced, so the
// value is the same on every scrape rather than depending on which pod last
// handled a request. Cardinality is bounded by the number of configured
// chains.
const web3PendingTransactionsStuck = getOrCreateGauge(
  dbRegistry,
  "keeperhub_web3_pending_transactions_stuck",
  "Pending transactions unconfirmed between 15 minutes and 24 hours after submission, by chain_id",
  ["chain_id"]
);

// KEEP-545: the previous DB-sourced gauge `keeperhub_workflow_execution_errors_total`
// has been removed. It was named with the `_total` counter suffix but was
// actually a poll-driven gauge that overwrote itself on every scrape with the
// all-time cumulative error count, which made every dashboard read it as a
// huge static number instead of recent activity. The replacement is the
// per-pod counter `keeperhub_workflow_execution_errors_created_total` below,
// incremented at the workflow-execution finalization site (see
// lib/workflow/finalize-error.ts) so it reflects actual new errors and
// composes correctly with PromQL `rate()` / `increase()` over time ranges.

// Workflow duration histogram as gauges (replaces histogram)
const workflowDurationBucket = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_execution_duration_ms_bucket",
  "Workflow execution duration histogram buckets",
  ["le"]
);

const workflowDurationSum = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_execution_duration_ms_sum",
  "Sum of workflow execution durations",
  []
);

const workflowDurationCount = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_execution_duration_ms_count",
  "Count of workflow executions with duration",
  []
);

// Step execution counts by status (populated from DB)
const stepExecutionsTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_step_executions_total",
  "Total workflow step executions",
  ["step_type", "status"]
);

// Step errors (derived from step executions with status=error)
const stepErrorsTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_step_errors_total",
  "Failed step executions",
  ["step_type"]
);

// Step duration histogram as gauges
const stepDurationBucket = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_step_duration_ms_bucket",
  "Workflow step duration histogram buckets",
  ["le"]
);

const stepDurationSum = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_step_duration_ms_sum",
  "Sum of workflow step durations",
  []
);

const stepDurationCount = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_step_duration_ms_count",
  "Count of workflow steps with duration",
  []
);

// Saturation gauges (DB-sourced)
const workflowQueueDepth = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_queue_depth",
  "Pending workflow jobs in queue",
  []
);

const workflowConcurrent = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_concurrent_count",
  "Current concurrent workflow executions",
  []
);

const activeUsers = getOrCreateGauge(
  dbRegistry,
  "keeperhub_user_active_daily",
  "Daily active users",
  []
);

// User metrics (DB-sourced)
const userTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_user_total",
  "Total registered users",
  []
);

const userVerified = getOrCreateGauge(
  dbRegistry,
  "keeperhub_user_verified_total",
  "Users with verified email",
  []
);

const userAnonymous = getOrCreateGauge(
  dbRegistry,
  "keeperhub_user_anonymous_total",
  "Anonymous users",
  []
);

const userWithWorkflows = getOrCreateGauge(
  dbRegistry,
  "keeperhub_user_with_workflows_total",
  "Users who have created at least one workflow",
  []
);

const userWithIntegrations = getOrCreateGauge(
  dbRegistry,
  "keeperhub_user_with_integrations_total",
  "Users who have configured at least one integration",
  []
);

// User info gauge (DB-sourced, one series per user)
const userInfo = getOrCreateGauge(
  dbRegistry,
  "keeperhub_user_info",
  "User info with email and name labels",
  ["email", "name", "verified", "created_at"]
);

// Organization metrics (DB-sourced)
const orgTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_total",
  "Total organizations",
  []
);

const orgMembersTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_members_total",
  "Total organization members across all orgs",
  []
);

const orgMembersByRole = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_members_by_role",
  "Organization members by role",
  ["role"]
);

const orgInvitationsPending = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_invitations_pending",
  "Pending organization invitations",
  []
);

const orgWithWorkflows = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_with_workflows_total",
  "Organizations with at least one workflow",
  []
);

// Organization info gauge (DB-sourced, one series per org).
// Includes plan + tier + billing_status so the Organization Directory
// table panel in Grafana can show those columns directly off this gauge
// without an extra Prometheus join. tier is "" (empty string) for free
// and enterprise orgs (no tier system).
const orgInfo = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_info",
  "Organization info with name, slug, plan, tier, and billing_status labels",
  ["org_name", "slug", "plan", "tier", "billing_status"]
);

// Billing-aware org metrics (DB-sourced)
//
// Org count broken down by (plan, tier, billing_status). One series per
// unique combination. tier="" for free / enterprise.
const orgTotalByPlan = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_total_by_plan",
  "Organizations grouped by plan, tier, and billing status",
  ["plan", "tier", "billing_status"]
);

// Trial funnel snapshot: orgs that ever started a trial, by current outcome.
// outcome="active" (still trialing), "converted" (now paying), "churned".
const billingTrialsByOutcome = getOrCreateGauge(
  dbRegistry,
  "keeperhub_billing_trials",
  "Orgs that have used a trial, by outcome (active|converted|churned)",
  ["outcome"]
);

// Per-org execution counts (rolling 30-day window). Keyed only on
// org_slug so the series identity stays stable when an org changes plan.
// Join with keeperhub_org_info for plan/billing_status context.
// Counts billable executions only (same predicate as the billing guard), so
// billing-blocked phantom rows and x402 pay-per-call runs are excluded.
const orgExecutions30d = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_executions_30d",
  "Billable workflow executions per org in the last 30 days",
  ["org_slug"]
);

// Per-org execution counts (current calendar month, used for plan limit
// pressure). Billable-only, matching what the billing guard counts.
const orgExecutionsMonth = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_executions_month",
  "Billable workflow executions per org since start of the current calendar month",
  ["org_slug"]
);

// Plan usage ratio: current-month billable executions / monthly limit. 0 when
// the plan is unlimited (enterprise) or when there is no usage. Drives the
// "approaching plan limit" alert and the dashboard heatmap. Billable-only, so
// an over-limit org whose triggers keep getting blocked stays at ~1.0 instead
// of climbing without bound.
const orgPlanUsageRatio = getOrCreateGauge(
  dbRegistry,
  "keeperhub_org_plan_usage_ratio",
  "Current-month billable executions divided by the org's plan monthly limit (0 = no pressure or unlimited)",
  ["org_slug"]
);

// Directional MRR per (plan, tier, billing_status) in USD cents. Computed
// from PLANS[plan].tiers[tier].monthlyPrice for every active/trialing/past_due
// subscription. Stripe Dashboard remains the source of truth for actual
// revenue accounting; this gauge is for trend/observability only.
//
// The billing_status label separates committed revenue from trial pipeline
// revenue. A trialing org carries its full tier price here but pays nothing
// yet, so query billing_status="trialing" to see the pipeline on its own.
const mrrUsdCents = getOrCreateGauge(
  dbRegistry,
  "keeperhub_mrr_usd_cents",
  "Approximate MRR in USD cents per (plan, tier, billing_status)",
  ["plan", "tier", "billing_status"]
);

// Committed MRR only: active and past_due subscriptions. Trialing orgs are
// excluded because they have not been charged. Their revenue stays visible
// through keeperhub_mrr_usd_cents{billing_status="trialing"}.
const mrrUsdCentsTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_mrr_usd_cents_total",
  "Approximate committed MRR in USD cents across all plans (excludes trials)",
  []
);

// Workflow definition metrics (DB-sourced)
const workflowTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_total",
  "Total workflow definitions",
  []
);

const workflowByVisibility = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_by_visibility",
  "Workflows by visibility",
  ["visibility"]
);

const workflowAnonymous = getOrCreateGauge(
  dbRegistry,
  "keeperhub_workflow_anonymous_total",
  "Anonymous workflows",
  []
);

// Schedule metrics (DB-sourced)
const scheduleTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_schedule_total",
  "Total workflow schedules",
  []
);

const scheduleEnabled = getOrCreateGauge(
  dbRegistry,
  "keeperhub_schedule_enabled_total",
  "Enabled workflow schedules",
  []
);

const scheduleByLastStatus = getOrCreateGauge(
  dbRegistry,
  "keeperhub_schedule_by_last_status",
  "Schedules by last run status",
  ["status"]
);

// Integration metrics (DB-sourced)
const integrationTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_integration_total",
  "Total integrations",
  []
);

const integrationManaged = getOrCreateGauge(
  dbRegistry,
  "keeperhub_integration_managed_total",
  "OAuth-managed integrations",
  []
);

const integrationByType = getOrCreateGauge(
  dbRegistry,
  "keeperhub_integration_by_type",
  "Integrations by type",
  ["type"]
);

// Infrastructure metrics (DB-sourced)
const apiKeyTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_apikey_total",
  "Total API keys",
  []
);

const chainTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_chain_total",
  "Total blockchain networks configured",
  []
);

const chainEnabled = getOrCreateGauge(
  dbRegistry,
  "keeperhub_chain_enabled_total",
  "Enabled blockchain networks",
  []
);

const walletTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_wallet_total",
  "Total active org wallets",
  []
);

const sessionActive = getOrCreateGauge(
  dbRegistry,
  "keeperhub_session_active_total",
  "Active (non-expired) sessions",
  []
);

// Hub vote metrics (DB-sourced)
const hubVotesTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_hub_votes_total",
  "Total hub workflow votes by direction",
  ["direction"]
);

const hubWorkflowScore = getOrCreateGauge(
  dbRegistry,
  "keeperhub_hub_workflow_score",
  "Top hub workflow scores",
  ["workflow_id"]
);

const hubWorkflowClones = getOrCreateGauge(
  dbRegistry,
  "keeperhub_hub_workflow_clones",
  "Top cloned hub workflows",
  ["workflow_id"]
);

const hubUserVotesTotal = getOrCreateGauge(
  dbRegistry,
  "keeperhub_hub_user_votes_total",
  "Top voters by vote count",
  ["user_id"]
);

// RPC failover metrics → apiRegistry (per-pod in-memory, scrape all pods)
// Per-request counters include "operation" label (read/write)
const RPC_CHAIN_LABELS = ["chain"];
const RPC_OPERATION_LABELS = ["chain", "operation"];

const rpcPrimaryAttempts = getOrCreateCounter(
  apiRegistry,
  "keeperhub_rpc_primary_attempts_total",
  "Total RPC requests attempted against primary endpoint",
  RPC_OPERATION_LABELS
);

const rpcPrimaryFailures = getOrCreateCounter(
  apiRegistry,
  "keeperhub_rpc_primary_failures_total",
  "Total RPC request failures on primary endpoint",
  RPC_OPERATION_LABELS
);

const rpcFallbackAttempts = getOrCreateCounter(
  apiRegistry,
  "keeperhub_rpc_fallback_attempts_total",
  "Total RPC requests attempted against fallback endpoint",
  RPC_OPERATION_LABELS
);

const rpcFallbackFailures = getOrCreateCounter(
  apiRegistry,
  "keeperhub_rpc_fallback_failures_total",
  "Total RPC request failures on fallback endpoint",
  RPC_OPERATION_LABELS
);

const rpcFailoverEvents = getOrCreateCounter(
  apiRegistry,
  "keeperhub_rpc_failover_events_total",
  "Total times primary failed and traffic switched to fallback",
  RPC_CHAIN_LABELS
);

const rpcRecoveryEvents = getOrCreateCounter(
  apiRegistry,
  "keeperhub_rpc_recovery_events_total",
  "Total times primary recovered and traffic switched back from fallback",
  RPC_CHAIN_LABELS
);

const rpcBothFailedEvents = getOrCreateCounter(
  apiRegistry,
  "keeperhub_rpc_both_failed_total",
  "Total times both primary and fallback endpoints failed",
  RPC_CHAIN_LABELS
);

const rpcCurrentProvider = getOrCreateGauge(
  apiRegistry,
  "keeperhub_rpc_using_fallback",
  "Whether the chain is currently using the fallback RPC (1=fallback, 0=primary)",
  RPC_CHAIN_LABELS
);

const rpcHealthState = getOrCreateGauge(
  apiRegistry,
  "keeperhub_rpc_health_state",
  "RPC health state per chain (0=primary/healthy, 1=fallback/degraded, 2=both_failed/down)",
  RPC_CHAIN_LABELS
);

const RPC_PROVIDER_OPERATION_LABELS = ["chain", "provider", "operation"];

const rpcLatency = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_rpc_latency_ms",
  "RPC request latency in milliseconds per chain and provider",
  RPC_PROVIDER_OPERATION_LABELS,
  [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000]
);

const RPC_ERROR_OPERATION_LABELS = [
  "chain",
  "provider",
  "error_type",
  "operation",
];

const rpcErrorsByType = getOrCreateCounter(
  apiRegistry,
  "keeperhub_rpc_errors_by_type_total",
  "RPC errors broken down by type (timeout, rate_limit, connection, rpc_error, revert)",
  RPC_ERROR_OPERATION_LABELS
);

// Active RPC health probe metrics → apiRegistry
const RPC_PROBE_LABELS = ["chain", "provider"];
const RPC_PROBE_ERROR_LABELS = ["chain", "provider", "error_type"];

const RPC_PROBE_UP_LABELS = ["chain", "provider", "endpoint"];

const rpcProbeUp = getOrCreateGauge(
  apiRegistry,
  "keeperhub_rpc_probe_up",
  "Whether the RPC endpoint responded to the health probe (1=up, 0=down)",
  RPC_PROBE_UP_LABELS
);

const rpcProbeLatency = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_rpc_probe_latency_ms",
  "Active health probe latency in milliseconds",
  RPC_PROBE_LABELS,
  [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 15_000]
);

const rpcProbeErrorsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_rpc_probe_errors_total",
  "Active health probe errors by type",
  RPC_PROBE_ERROR_LABELS
);

const rpcProbeLastSuccess = getOrCreateGauge(
  apiRegistry,
  "keeperhub_rpc_probe_last_success_timestamp",
  "Unix timestamp of last successful probe per endpoint",
  RPC_PROBE_LABELS
);

// Database connectivity probe metrics -> apiRegistry (per pod)
const DB_PROBE_LABELS = ["path"];

const dbProbeUp = getOrCreateGauge(
  apiRegistry,
  "keeperhub_db_probe_up",
  "Whether this pod reached the database on its last probe (1=up, 0=down)",
  DB_PROBE_LABELS
);

const dbProbeLatency = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_db_probe_latency_ms",
  "Database probe attempt round-trip in milliseconds",
  DB_PROBE_LABELS,
  [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000]
);

const dbProbeFailures = getOrCreateCounter(
  apiRegistry,
  "keeperhub_db_probe_failures_total",
  "Failed database probe attempts by reason",
  ["path", "reason"]
);

const dbProbeLastSuccess = getOrCreateGauge(
  apiRegistry,
  "keeperhub_db_probe_last_success_timestamp_seconds",
  "Unix time in seconds of the last successful database probe",
  DB_PROBE_LABELS
);

// API-process metrics → apiRegistry (per-pod in-memory, scrape all pods)
const webhookLatency = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_api_webhook_latency_ms",
  "Webhook trigger response time in milliseconds",
  WEBHOOK_LABELS,
  [10, 25, 50, 100, 250, 500]
);

const statusLatency = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_api_status_latency_ms",
  "Status polling response time in milliseconds",
  ["status_code", "status", "execution_status"],
  [5, 10, 25, 50, 100]
);

const pluginDuration = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_plugin_action_duration_ms",
  "Plugin action execution duration in milliseconds",
  PLUGIN_LABELS,
  [50, 100, 250, 500, 1000, 2000, 5000]
);

const aiDuration = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_ai_generation_duration_ms",
  "AI workflow generation duration in milliseconds",
  ["status"],
  [500, 1000, 2000, 5000, 10_000, 20_000]
);

// Executor pipeline latency histograms (issue #2289) -> apiRegistry (per-pod,
// scrape all pods). The executor records these in its own process for the
// receive->dispatch hand-off and for in-process runs end-to-end.
//
// Runtime histograms are the right choice here despite the note above
// histogramMap saying workflow execution/step metrics moved to DB-sourced
// gauges: that decision covers workflow.execution.duration_ms and
// workflow.step.duration_ms, whose per-row data the database already holds.
// These two measure the SQS queue leg and the dispatch hand-off - intervals
// between stages that happen in memory and leave no database timestamps - so
// a DB-sourced gauge cannot reconstruct them. Deliberate exception, not an
// oversight.
const EXECUTOR_LATENCY_LABELS = ["trigger_type", "dispatch_target", "stage"];

const executorDispatchLatency = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_executor_dispatch_latency_ms",
  "Time from SQS receive to the dispatch hand-off (or to engine start for in-process runs), split by trigger, dispatch target and stage",
  EXECUTOR_LATENCY_LABELS,
  [50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000]
);

const executorExecutionLatency = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_executor_execution_latency_ms",
  "Full executor-visible execution lifetime (SQS receive to terminal state) for in-process runs, split by trigger, dispatch target and stage",
  EXECUTOR_LATENCY_LABELS,
  [100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000, 300_000]
);

// The headline measurement issue #2289 asks for: the distribution of time
// from the trigger event being observed by the tracker to the transaction
// actually being broadcast to the chain. Populated where both endpoints are
// known: in-process runs (sidecar marker read back after the run) and k8s-job
// runs (the runner ships point observations over the counter-delta ingest,
// which the executor folds into this histogram - see
// keeperhub-executor/lib/metrics-shipping.ts and observation-applier.ts).
const executorBroadcastLatency = getOrCreateHistogram(
  apiRegistry,
  "keeperhub_executor_broadcast_latency_ms",
  "Time from trigger observed by the tracker to the transaction broadcast to the chain, split by trigger and dispatch target",
  ["trigger_type", "dispatch_target"],
  [250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000, 120_000, 300_000]
);

// Warm runner pool (keeperhub-executor/warm-pool.ts) -> apiRegistry: each
// executor replica owns its own pool, so these are per-pod and summed in
// queries. claim_result is claimed | miss | org_limited | invalid |
// refused | unacknowledged | not_entitled.
const executorWarmPoolReady = getOrCreateGauge(
  apiRegistry,
  "keeperhub_executor_warm_pool_ready",
  "Warm runner pods holding an open claim request on this executor replica",
  []
);

const executorWarmPoolStarting = getOrCreateGauge(
  apiRegistry,
  "keeperhub_executor_warm_pool_starting",
  "Warm runner Jobs created by this executor replica whose pod has not polled yet",
  []
);

const executorWarmPoolClaimsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_executor_warm_pool_claims_total",
  "Low-latency dispatches by outcome: claimed by a warm pod; miss, org_limited, invalid, refused or unacknowledged (fell back to a per-run Job); or not_entitled",
  ["claim_result", "trigger_type"]
);

const runSourceTimeDroppedTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_run_source_time_dropped_total",
  "Source times of runs that failed their check and were ignored, by message field and reason. The run itself is not affected",
  ["field", "reason"]
);

/** Not through the shared collector, which also logs a line for each count. */
export function recordSourceTimeDropped(labels: {
  field: string;
  reason: string;
}): void {
  runSourceTimeDroppedTotal.inc(labels);
}

// Broadcast attempts, bumped by the process that performed the broadcast and
// merged into the executor's registry via the counter-delta ingest. The
// workflow.executions counters on Job pods use the same channel; the delta
// ingest deliberately avoids re-scaling fleet-wide rates from per-pod totals,
// so broadcast visibility is additive here rather than approximate.
// Exported for the executor's pod-side shipping path (metrics-shipping), which
// increments it locally before sending deltas over the ingest.
export const executorBroadcastsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_executor_broadcasts_total",
  "Transactions broadcast to the chain by executor-dispatched runs, merged from pod counter deltas",
  []
);

// Broadcast marker writes that failed with something other than the expected
// first-wins EEXIST (issue #2289 review). A sustained rise means the sidecar
// filesystem is unavailable and the executor.broadcast.latency_ms histogram
// is silently losing every sample; this counter is what tells "no broadcasts
// happened" apart from "broadcasts happened and none could be recorded".
// Same channel as broadcasts_total: bumped by the process that performed the
// write and merged into the executor's registry via the counter-delta ingest.
export const executorBroadcastWriteFailuresTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_executor_broadcast_write_failures_total",
  "Broadcast marker writes failed for a reason other than the first-wins EEXIST race",
  []
);

// Sponsorship counters
const SPONSORSHIP_LABELS = ["chain_id", "organization_id"];

const sponsorshipTransactions = getOrCreateCounter(
  apiRegistry,
  "keeperhub_sponsorship_transactions_total",
  "Total sponsored transactions",
  SPONSORSHIP_LABELS
);

const sponsorshipGasUsed = getOrCreateCounter(
  apiRegistry,
  "keeperhub_sponsorship_gas_used_total",
  "Total gas units consumed by sponsored transactions",
  SPONSORSHIP_LABELS
);

const sponsorshipGasCostUsdMicro = getOrCreateCounter(
  apiRegistry,
  "keeperhub_sponsorship_gas_cost_usd_micro_total",
  "Total gas cost in micro-USD for sponsored transactions",
  SPONSORSHIP_LABELS
);

// Billing lifecycle counters (API-process, emitted from the webhook handler
// in lib/billing/handle-billing-event.ts). These give Grafana time-series
// for subscription churn, invoice failure rate, and overage events without
// reading Stripe directly.
const BILLING_LIFECYCLE_LABELS = ["plan", "tier"];
const BILLING_INVOICE_LABELS = ["plan"];
const BILLING_PLAN_CHANGE_LABELS = ["from_plan", "to_plan", "direction"];

const billingSubscriptionCreated = getOrCreateCounter(
  apiRegistry,
  "keeperhub_billing_subscription_created_total",
  "Subscriptions created (paid plan attached after checkout)",
  BILLING_LIFECYCLE_LABELS
);

const billingTrialStarted = getOrCreateCounter(
  apiRegistry,
  "keeperhub_billing_trial_started_total",
  "Free trials started at checkout",
  BILLING_LIFECYCLE_LABELS
);

const billingTrialConverted = getOrCreateCounter(
  apiRegistry,
  "keeperhub_billing_trial_converted_total",
  "Trials that converted to a paying subscription (trialing -> active)",
  BILLING_LIFECYCLE_LABELS
);

const billingSubscriptionUpdated = getOrCreateCounter(
  apiRegistry,
  "keeperhub_billing_subscription_updated_total",
  "Subscription update events received from the billing provider",
  BILLING_INVOICE_LABELS
);

const billingSubscriptionCanceled = getOrCreateCounter(
  apiRegistry,
  "keeperhub_billing_subscription_canceled_total",
  "Subscriptions canceled (provider-side or downgraded to free)",
  BILLING_LIFECYCLE_LABELS
);

const billingSubscriptionPlanChanged = getOrCreateCounter(
  apiRegistry,
  "keeperhub_billing_subscription_plan_changed_total",
  "Subscription plan changes (upgrade/downgrade), labeled by direction",
  BILLING_PLAN_CHANGE_LABELS
);

const billingInvoicePaid = getOrCreateCounter(
  apiRegistry,
  "keeperhub_billing_invoice_paid_total",
  "Invoices paid via the billing provider",
  BILLING_INVOICE_LABELS
);

const billingInvoiceFailed = getOrCreateCounter(
  apiRegistry,
  "keeperhub_billing_invoice_failed_total",
  "Invoice payment failures (past_due / payment_failed)",
  BILLING_INVOICE_LABELS
);

const billingOverageCharged = getOrCreateCounter(
  apiRegistry,
  "keeperhub_billing_overage_charged_total",
  "Overage charges issued for plan limit excess",
  BILLING_INVOICE_LABELS
);

// Traffic counters
const pluginInvocations = getOrCreateCounter(
  apiRegistry,
  "keeperhub_plugin_invocations_total",
  "Total plugin invocations",
  ["plugin_name", "action_name", "org_slug", "plan"]
);

// Runtime counter incremented exactly once per workflow_executions row creation,
// labelled by trigger_type (block | schedule | event | manual | webhook | scheduled).
// Used by the Grafana "zero executions in N min" alert family - increase()[window]
// == 0 with no_data_state="Alerting" fires when a trigger_type stalls.
//
// Distinct from "workflow.executions.total" (a DB-sourced gauge of all-time counts
// by status+org_slug) - that metric is computed via SQL in updateDbMetrics().
const workflowExecutionsStartedTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_workflow_executions_started_total",
  "Workflow executions started (counter), labelled by trigger_type",
  ["trigger_type"]
);

// prom-client only materialises a labelled child series on its first inc(),
// so a low-volume label like webhook can go its entire lifetime without ever
// being observed at 0 (it is "born" already at 1 or 2). increase() over any
// window then reads 0 even though real executions happened, because there
// is no earlier sample to diff against. Pre-registering every known
// trigger_type at 0 on module load (every pod, on every start) guarantees
// Prometheus always has a starting point to compute increase() from.
for (const triggerType of TRIGGER_TYPES) {
  workflowExecutionsStartedTotal.inc({ trigger_type: triggerType }, 0);
}

// KEEP-612 detection signal. lib/safe-fetch.ts increments this every time
// a SSRF-blocklisted destination (or DNS-resolve-mismatch) is refused. The
// `shadow` label distinguishes enforce-mode rejects (shadow=false, the
// actionable signal) from observe-only logs (shadow=true). Grafana alerts
// on this metric live in
// techops_infrastructure/grafana/keeperhub-dashboards/keeperhub_metrics_alerts.tf
// as `safe_fetch_blocks_alert`.
const safeFetchBlocks = getOrCreateCounter(
  apiRegistry,
  "keeperhub_safe_fetch_blocks_total",
  "safe_fetch refused outbound HTTP requests, labelled by reason / plugin_name / shadow",
  ["reason", "plugin_name", "shadow"]
);

// Degradation signal for the per-organization MCP rate limit. Every increment
// is a decision served by the per-pod fallback instead of the shared Redis
// window, i.e. a decision taken against a ceiling of LIMIT * num_replicas
// rather than LIMIT. A non-zero rate here means the fleet-wide limit is not
// being enforced.
const mcpRateLimitDegraded = getOrCreateCounter(
  apiRegistry,
  "keeperhub_mcp_rate_limit_degraded_total",
  "MCP rate-limit decisions served from the per-pod fallback because the shared Redis window was unavailable, labelled by reason",
  ["reason"]
);

// Retirement evidence for the chain-scoped protocol action-slug aliases in
// lib/protocol-action-aliases.ts. Each alias entry exists only so workflows
// saved against a slug whose contract left an L2 keep running there; an entry
// whose series stays at zero across a full schedule cycle has no traffic left
// and can be deleted. Cardinality is bounded by the table (four action types
// over three chain ids today).
const protocolAliasRedirects = getOrCreateCounter(
  apiRegistry,
  "keeperhub_protocol_alias_redirects_total",
  "Protocol action types resolved onto a renamed replacement slug by the chain-scoped alias table, labelled by action_type and chain_id",
  ["action_type", "chain_id"]
);

// Error counters
const pluginErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_plugin_action_errors_total",
  "Failed plugin actions",
  ["plugin_name", "action_name", "error_type", "org_slug", "plan"]
);

const apiErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_api_errors_total",
  "API errors by status code",
  ["endpoint", "status_code", "error_type", "org_slug", "plan"]
);

// Common labels for all error counters (allows any subset to be used).
// Exported so the KEEP-545 regression test can snapshot the canonical set
// and prevent any panel-affecting label from being removed silently.
export const ERROR_LABELS = [
  "error_category",
  "error_context",
  "error_type",
  "plugin_name",
  "action_name",
  "service",
  "chain_id",
  "table",
  "endpoint",
  "component",
  "workflow_id",
  "execution_id",
  "integration_id",
  "status_code",
  "org_slug",
  "plan",
];

// User-caused error counters (from unified logging system)
const userValidationErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_user_validation_total",
  "User validation errors",
  ERROR_LABELS
);

const userConfigurationErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_user_configuration_total",
  "User configuration errors",
  ERROR_LABELS
);

const userAuthorizationErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_user_authorization_total",
  "User authorization errors",
  ERROR_LABELS
);

const externalServiceErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_external_service_total",
  "External service errors",
  ERROR_LABELS
);

const networkRpcErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_network_rpc_total",
  "Network and RPC errors",
  ERROR_LABELS
);

const transactionBlockchainErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_transaction_blockchain_total",
  "Transaction and blockchain errors",
  ERROR_LABELS
);

// System-caused error counters (from unified logging system)
const systemDatabaseErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_system_database_total",
  "System database errors",
  ERROR_LABELS
);

const systemAuthErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_system_auth_total",
  "System authentication errors",
  ERROR_LABELS
);

const systemProviderErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_system_provider_total",
  "System errors from providers KeeperHub depends on",
  ERROR_LABELS
);

const systemInfrastructureErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_system_infrastructure_total",
  "System infrastructure errors",
  ERROR_LABELS
);

const systemWorkflowEngineErrors = getOrCreateCounter(
  apiRegistry,
  "keeperhub_errors_system_workflow_engine_total",
  "System workflow engine errors",
  ERROR_LABELS
);

// KEEP-545: per-execution-row counter incremented exactly once when a
// workflow execution is finalized with status='error'. Replaces the old
// poll-driven `keeperhub_workflow_execution_errors_total` gauge that
// overwrote itself with the all-time cumulative count on every scrape.
//
// Labels:
//   org_slug       per-organization slug (or ANONYMOUS_ORG_SLUG for personal)
//   error_category one of the ErrorCategory enum values (validation,
//                  configuration, database, workflow_engine, etc.)
//   error_type     "user" for workflow-author bugs, "system" for engine/infra,
//                  "external" for third-party dependency transport failures,
//                  "provider" for a provider KeeperHub runs on (managed RPC,
//                  wallet custody, gas sponsorship)
//
// Cardinality: ~200 active orgs * 10 categories * 4 = 8k worst case;
// realistic ~1k (most orgs hit 1-2 categories).
const workflowExecutionErrorsCreated = getOrCreateCounter(
  apiRegistry,
  "keeperhub_workflow_execution_errors_created_total",
  "Workflow execution errors observed since pod start, by classification",
  ["org_slug", "error_category", "error_type"]
);

export function recordWorkflowExecutionError(labels: {
  orgSlug: string;
  errorCategory: string;
  errorType: ExecutionErrorType;
}): void {
  workflowExecutionErrorsCreated.inc({
    org_slug: labels.orgSlug,
    error_category: labels.errorCategory,
    error_type: labels.errorType,
  });
}

// Per-execution terminal counter: incremented once per execution finalization
// (success | error | system_error | not_landed), gated on the CAS-guarded terminal write so
// lost finalize races are not counted. Unlike errors_created it also counts
// successes, so windowed success-rate SLIs can be computed per org from
// increase() without reading the 30-day executions gauge. Non-error rows carry
// error_type="na". Cardinality is the same order as errors_created.
const workflowExecutionsFinished = getOrCreateCounter(
  apiRegistry,
  "keeperhub_workflow_executions_finished_total",
  "Workflow executions finished since pod start, by terminal status (success, error, system_error, not_landed; cancellations are not counted), org_slug and error_type",
  ["status", "org_slug", "error_type"]
);

export function recordWorkflowExecutionFinished(labels: {
  status: "success" | "unconfirmed" | "not_landed" | ErrorStatus;
  orgSlug: string;
  errorType: ExecutionErrorType | typeof NA_ERROR_TYPE;
}): void {
  workflowExecutionsFinished.inc({
    status: labels.status,
    org_slug: labels.orgSlug,
    error_type: labels.errorType,
  });
}

// Runs refused before they started, or whose bundle step skipped behind an
// earlier run's bundle in flight or waited for its Not before time. Its own series rather than a
// `finished` status: such a run belongs in neither the error count nor the
// success-rate denominator, but it still has to be visible in Prometheus.
const workflowExecutionsSkipped = getOrCreateCounter(
  apiRegistry,
  "keeperhub_workflow_executions_skipped_total",
  "Workflow executions skipped, by org_slug and reason: plan refusals (execution_limit, plan_feature, payg_unpaid) and lifecycle skips the executor resolves (not_found, deleted, deactivated, org_deactivated, disabled, schedule_invalid), which never started, bundle_in_flight (a bundle step found an earlier run's bundle in flight and sent nothing; the run's other steps still ran and may have sent transactions), bundle_waiting (a bundle step's Not before time was still too far ahead, so it sent nothing), bundle_paused (an operator paused bundle sends, so a bundle step sent nothing), bundle_switch_unread (the bundle send switch could not be read yet, so a bundle step sent nothing) and platform_paused (a missed-slot run dropped by the executor while an operator paused missed-slot runs). Not failures.",
  ["org_slug", "reason"]
);

export function recordWorkflowExecutionSkipped(labels: {
  orgSlug: string;
  reason: string;
}): void {
  workflowExecutionsSkipped.inc({
    org_slug: labels.orgSlug,
    reason: labels.reason,
  });
}

// Compensation series for the finished counter. selfHealWorkflowAfterLateStepCommit
// flips error -> success after finalization has already emitted
// finished{status="error"|"system_error"}, and a counter cannot be
// decremented, so dashboards correct the per-org SLI with this series
// (successes += healed, failures -= healed).
const workflowExecutionsHealed = getOrCreateCounter(
  apiRegistry,
  "keeperhub_workflow_executions_healed_total",
  "Workflow executions self-healed from error to success after finalization, by org_slug",
  ["org_slug"]
);

export function recordWorkflowExecutionHealed(labels: {
  orgSlug: string;
}): void {
  workflowExecutionsHealed.inc({ org_slug: labels.orgSlug });
}

// A not landed run re-settled after its transaction was mined later. The
// finished counter already holds it as not_landed, so dashboards move it with
// this series (not_landed -= n, and success or error += n).
const workflowExecutionsLateLanded = getOrCreateCounter(
  apiRegistry,
  "keeperhub_workflow_executions_late_landed_total",
  "Not landed workflow executions re-settled after a transaction in them was mined later, by org_slug and status (success, or error when it reverted)",
  ["org_slug", "status"]
);

export function recordWorkflowExecutionLateLanded(labels: {
  orgSlug: string;
  status: "success" | "error";
}): void {
  workflowExecutionsLateLanded.inc({
    org_slug: labels.orgSlug,
    status: labels.status,
  });
}

// Bundle sends (Send as Bundle / Bundle and public). Recorded in runner pods and
// shipped to the executor (keeperhub-executor/lib/metrics-shipping.ts).
// outcome: landed, not_landed, pending (public copy out, not mined yet),
// skipped (behind an earlier bundle, or waiting for Not before), refused
// (nothing sent: paused, over quota, run time) or failed (an error after the checks).
export const bundleSendsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_bundle_sends_total",
  "Bundle step sends by chain_id and outcome (landed, not_landed, pending, skipped, refused, failed)",
  ["chain_id", "outcome"]
);

// One per builder per target block. answer: accepted, refused, unknown,
// rate_limited (the builder throttled us; read as unknown) or not_sent (over
// this process's BUNDLE_BUILDER_RPS budget). builder is the operator's label.
export const bundleBuilderAnswersTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_bundle_builder_answers_total",
  "Builder answers to eth_sendBundle by chain_id, builder and answer (accepted, refused, unknown, rate_limited, not_sent)",
  ["chain_id", "builder", "answer"]
);

// A bundle transaction mined although it reverts, other than the public copy: a builder
// broke the bundle rules or the signed transaction was mined outside the bundle. The wallet paid its gas.
export const bundlePaidRevertsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_bundle_paid_reverts_total",
  "Bundle transactions mined although they revert (not the public copy), by chain_id; the wallet paid their gas",
  ["chain_id"]
);

// A bundle step found BUNDLE_SEARCHER_PRIVATE_KEY missing or invalid.
export const bundleSearcherKeyProblemsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_bundle_searcher_key_problems_total",
  "Bundle steps that found the searcher key unusable, by reason (missing, invalid)",
  ["reason"]
);

// 1 while an operator has a platform switch off (platform_switches), else 0.
const platformSwitchOff = getOrCreateGauge(
  dbRegistry,
  "keeperhub_platform_switch_off",
  "1 while a platform switch is turned off in platform_switches (bundle_send, skip_if_running, missed_slot_runs, run_times), else 0",
  ["switch"]
);

// Age of each chain's newest accepted builder-coverage measurement.
const builderCoverageMeasuredAgeSeconds = getOrCreateGauge(
  dbRegistry,
  "keeperhub_builder_coverage_measured_age_seconds",
  "Seconds since each chain's newest accepted builder block-share measurement, by chain_id",
  ["chain_id"]
);

// ─── Scan-to-automate funnel (v1.13) ─────────────────────────────────────────
// Usage and conversion signals for the anonymous /scan landing page. Volume
// (requests by outcome), effectiveness (cache hit ratio, empty vs populated
// results), and the funnel itself (anon sign-in intents, workflows created
// from suggestions). All label sets are small fixed enums — no per-address
// or per-user labels, so cardinality is bounded.

const scanRequestsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_scan_requests_total",
  "Scan API requests by outcome (success = suggestions returned, empty = scan ran but produced none)",
  ["status"]
);

export type ScanRequestStatus =
  | "success"
  | "empty"
  | "failure"
  | "rate_limited"
  | "invalid_query"
  | "ens_unresolved";

export function recordScanRequest(status: ScanRequestStatus): void {
  scanRequestsTotal.inc({ status });
}

const scanCacheLookupsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_scan_cache_lookups_total",
  "Scan result cache lookups by result; miss count approximates unique addresses scanned per 5-min TTL window",
  ["result"]
);

export function recordScanCacheLookup(result: "hit" | "miss"): void {
  scanCacheLookupsTotal.inc({ result });
}

// Anonymous funnel round-trip: "created" when an anonymous visitor clicks
// "Use this workflow" (pending_scan cookie set), "consumed" when the runner
// picks the intent up after sign-in. consumed/created is the anon-to-signup
// conversion rate of the funnel.
const scanIntentsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_scan_intents_total",
  "Anonymous scan funnel intents by stage (created = pre-auth CTA click, consumed = post-auth resume)",
  ["stage"]
);

export function recordScanIntent(stage: "created" | "consumed"): void {
  scanIntentsTotal.inc({ stage });
}

// Conversion event: a workflow was created through POST /api/workflows/create,
// labelled by the originating surface. The scan drawer / pending-scan runner
// send an x-keeperhub-source header; anything absent or unrecognised counts
// as "other" so the label set stays a fixed allowlist.
const WORKFLOW_CREATED_SOURCES = new Set(["scan-run", "scan-schedule"]);

const workflowsCreatedBySource = getOrCreateCounter(
  apiRegistry,
  "keeperhub_workflows_created_total",
  "Workflows created via the create API, by originating surface (scan-run, scan-schedule, other)",
  ["source"]
);

export function recordWorkflowCreatedFromSource(
  sourceHeader: string | null
): void {
  const source =
    sourceHeader && WORKFLOW_CREATED_SOURCES.has(sourceHeader)
      ? sourceHeader
      : "other";
  workflowsCreatedBySource.inc({ source });
}

// Per-workflow error counter used exclusively for managed-client alert dedup.
// Labels are kept to (workflow_id, org_slug, error_type) — no error_category —
// so cardinality stays bounded: only workflows that actually fail contribute
// series, and the set of actively-failing workflows at any moment is small.
// Cardinality ceiling: ~N_failing_workflows * 2 orgs * 4 error_types ≪ 1k.
const workflowExecutionErrorsByWorkflow = getOrCreateCounter(
  apiRegistry,
  "keeperhub_workflow_execution_errors_by_workflow_total",
  "Workflow execution errors by workflow_id, for per-workflow alert dedup",
  ["workflow_id", "org_slug", "error_type"]
);

export function recordWorkflowExecutionErrorByWorkflow(labels: {
  workflowId: string;
  orgSlug: string;
  errorType: ExecutionErrorType;
}): void {
  workflowExecutionErrorsByWorkflow.inc({
    workflow_id: labels.workflowId,
    org_slug: labels.orgSlug,
    error_type: labels.errorType,
  });
}

// ─── KEEP-1042 execution retention ───────────────────────────────────────────
// Emitted by the `retention` CronJob's route. The job runs in whichever app pod
// the service picks, so these live in apiRegistry: the counter is summed across
// pods, and the freshness gauge must be read with max() -- pods that never
// served a run export the initial 0.

const retentionRowsPurged = getOrCreateCounter(
  apiRegistry,
  "keeperhub_execution_retention_rows_purged_total",
  "Execution rows deleted (or output_raw nulled) by the retention job, by pass",
  ["pass"]
);

const retentionRuns = getOrCreateCounter(
  apiRegistry,
  "keeperhub_execution_retention_runs_total",
  "Retention job runs by result",
  ["result"]
);

// Seconds since the retention job last completed a run. This is the health
// signal for the job, NOT the oldest-row age: enterprise orgs keep a year of
// logs, so min(started_at) is pinned by them and would not move at all if the
// short-window passes silently stopped working.
const retentionLastSuccess = getOrCreateGauge(
  apiRegistry,
  "keeperhub_execution_retention_last_success_timestamp_seconds",
  "Unix timestamp of the last successful retention run (read with max() across pods)",
  []
);

export function recordRetentionRowsPurged(pass: string, rows: number): void {
  if (rows > 0) {
    retentionRowsPurged.inc({ pass }, rows);
  }
}

export function recordRetentionRun(result: "success" | "failure"): void {
  retentionRuns.inc({ result });
  if (result === "success") {
    retentionLastSuccess.set(Date.now() / 1000);
  }
}

// How many organizations the job resolved onto each retention window. This is
// the check that the window an organization gets is the window it pays for:
// most organizations have no subscription row and fall back to the default, and
// until this job nothing ever read `logRetentionDays`, so a wrong or missing
// plan value cost nothing and could be sitting there unnoticed. Bounded
// cardinality -- one series per distinct window, four today.
const retentionWindowOrganizations = getOrCreateGauge(
  apiRegistry,
  "keeperhub_execution_retention_window_organizations",
  "Organizations resolved onto each step-log retention window, by window length in days",
  ["retention_days"]
);

const retentionWindowRows = getOrCreateCounter(
  apiRegistry,
  "keeperhub_execution_retention_window_rows_total",
  "Step-log rows purged by the plan-window pass, by window length in days",
  ["retention_days"]
);

export function recordRetentionWindow(
  retentionDays: number,
  organizationCount: number,
  rows: number
): void {
  const label = { retention_days: String(retentionDays) };
  retentionWindowOrganizations.set(label, organizationCount);
  if (rows > 0) {
    retentionWindowRows.inc(label, rows);
  }
}

const slowQueries = getOrCreateCounter(
  apiRegistry,
  "keeperhub_db_query_slow_total",
  "Slow database queries (>100ms)",
  DB_LABELS
);

// Saturation gauge (API-process, per-pod)
const dbPoolUtilization = getOrCreateGauge(
  apiRegistry,
  "keeperhub_db_pool_utilization_percent",
  "Database connection pool utilization percentage",
  POOL_LABELS
);

// Process memory gauges (API-process, per-pod). No labels: each value belongs
// to one process, and the pod identity arrives with the scrape.
//
// The _peak_ variants carry the high-water mark of the window between scrapes,
// sampled every second by lib/metrics/instrumentation/process-memory.ts. They
// exist because the container-level metrics cannot resolve the spike that
// causes an OOM kill: cadvisor samples once per 60s, and a 30s scrape of an
// instantaneous gauge has the same blind spot.
const processMemoryRss = getOrCreateGauge(
  apiRegistry,
  "keeperhub_process_memory_rss_bytes",
  "Resident set size of the Node.js process in bytes",
  []
);

const processMemoryHeapUsed = getOrCreateGauge(
  apiRegistry,
  "keeperhub_process_memory_heap_used_bytes",
  "V8 heap in use by the Node.js process in bytes",
  []
);

const processMemoryExternal = getOrCreateGauge(
  apiRegistry,
  "keeperhub_process_memory_external_bytes",
  "Memory held by C++ objects bound to JavaScript, in bytes",
  []
);

const processMemoryArrayBuffers = getOrCreateGauge(
  apiRegistry,
  "keeperhub_process_memory_array_buffers_bytes",
  "Memory held by ArrayBuffers and Buffers, in bytes (a subset of external)",
  []
);

const processMemoryRssPeak = getOrCreateGauge(
  apiRegistry,
  "keeperhub_process_memory_rss_peak_bytes",
  "Highest resident set size seen since the previous scrape, in bytes",
  []
);

const processMemoryHeapUsedPeak = getOrCreateGauge(
  apiRegistry,
  "keeperhub_process_memory_heap_used_peak_bytes",
  "Highest V8 heap in use seen since the previous scrape, in bytes",
  []
);

const processMemoryExternalPeak = getOrCreateGauge(
  apiRegistry,
  "keeperhub_process_memory_external_peak_bytes",
  "Highest external memory seen since the previous scrape, in bytes",
  []
);

const processMemoryArrayBuffersPeak = getOrCreateGauge(
  apiRegistry,
  "keeperhub_process_memory_array_buffers_peak_bytes",
  "Highest ArrayBuffer memory seen since the previous scrape, in bytes",
  []
);

// cgroup v2 accounting for this container. This is the number the OOM killer
// compares against the limit, so it decides whether the process lives, and it
// counts page cache that RSS does not.
//
// The peak matters most. The kernel maintains it continuously, so it cannot
// miss a spike that opens and closes between two reads - unlike every gauge
// above it, and unlike cadvisor, which samples once per 60s.
const containerMemoryCurrent = getOrCreateGauge(
  apiRegistry,
  "keeperhub_container_memory_current_bytes",
  "Current cgroup v2 memory charge for this container, in bytes",
  []
);

const containerMemoryPeak = getOrCreateGauge(
  apiRegistry,
  "keeperhub_container_memory_peak_bytes",
  "Kernel high-water mark of cgroup memory since this container started, in bytes",
  []
);

const containerMemoryLimit = getOrCreateGauge(
  apiRegistry,
  "keeperhub_container_memory_limit_bytes",
  "cgroup v2 memory limit for this container, in bytes",
  []
);

const containerMemoryOomKills = getOrCreateGauge(
  apiRegistry,
  "keeperhub_container_memory_oom_kills",
  "OOM kills the kernel performed in this cgroup since the container started",
  []
);

// prom-client's default Node.js metrics, on apiRegistry for the same reason the
// gauges above are: only /api/metrics/api is scraped from the app pods, and
// these values are per-pod. They add the per-V8-space heap breakdown, GC pause
// counts and durations, and event-loop lag, which is what separates a burst
// that returns its memory from growth that does not.
//
// The flag lives on globalThis for the same reason the registries do: a dev
// hot reload re-evaluates this module, and a second collectDefaultMetrics call
// against the retained registry throws on the duplicate names.
const globalForRuntimeMetrics = globalThis as unknown as {
  nodeRuntimeMetricsRegistered: boolean | undefined;
};

if (!globalForRuntimeMetrics.nodeRuntimeMetricsRegistered) {
  globalForRuntimeMetrics.nodeRuntimeMetricsRegistered = true;
  collectDefaultMetrics({ register: apiRegistry });
}

// TODO(HARDEN-03 / v1.13): register keeperhub_scan_address_duration_ms
// (histogram, label: status), keeperhub_scan_cache_hit_total,
// keeperhub_scan_cache_miss_total, and keeperhub_scan_zerion_calls_total
// here (in apiRegistry) and wire them into histogramMap/counterMap when a
// Grafana scan dashboard is added. Console-mode emission via
// getMetricsCollector() covers HARDEN-03 for v1.13; no live registration yet.

// Allowed labels per error metric (must match counter definitions)
const errorLabelAllowlist: Record<string, string[]> = {
  "workflow.execution.errors": [
    "workflow_id",
    "trigger_type",
    "error_type",
    "org_slug",
    "plan",
  ],
  "workflow.step.errors": ["step_type", "error_type", "org_slug", "plan"],
  "plugin.action.errors": [
    "plugin_name",
    "action_name",
    "error_type",
    "org_slug",
    "plan",
  ],
  "api.errors.total": [
    "endpoint",
    "status_code",
    "error_type",
    "org_slug",
    "plan",
  ],
};

/**
 * Filter labels to only include allowed ones for a specific metric.
 *
 * Precedence: a metric in `errorLabelAllowlist` uses that legacy allowlist;
 * otherwise the counter's own declared `labelNames` are used as the allowlist.
 * Either way, unknown labels are silently dropped before reaching prom-client.
 *
 * This prevents callers from accidentally exploding the labelset with
 * high-cardinality fields (contract addresses, transaction hashes, raw error
 * messages, etc.) and -- critically -- prevents prom-client from throwing
 * "Added label X is not included in initial labelset" out of metric code,
 * which would otherwise bubble up through `logUserError` and break the
 * user-facing API call that emitted the log.
 */
function filterLabelsForMetric(
  metricName: string,
  counter: Counter,
  labels: Record<string, string>
): Record<string, string> {
  const allowed =
    errorLabelAllowlist[metricName] ??
    (counter as Counter & { labelNames?: string[] }).labelNames;

  if (!allowed) {
    return labels;
  }

  const filtered: Record<string, string> = {};
  for (const key of allowed) {
    if (key in labels) {
      filtered[key] = labels[key];
    }
  }
  return filtered;
}

// Metric name to histogram/counter/gauge mapping
// Note: Workflow execution/step metrics are now DB-sourced gauges, not histograms/counters

// Metrics that are DB-sourced and should be silently ignored when called via runtime instrumentation
// These are populated from database queries in updateDbMetrics(), not from runtime calls
const dbSourcedMetrics = new Set([
  "workflow.execution.duration_ms",
  "workflow.step.duration_ms",
  "workflow.executions.total",
  "workflow.execution.errors",
  "workflow.step.errors",
  "workflow.queue.depth",
  "workflow.concurrent.count",
]);

const histogramMap: Record<string, Histogram> = {
  "api.webhook.latency_ms": webhookLatency,
  "api.status.latency_ms": statusLatency,
  "plugin.action.duration_ms": pluginDuration,
  "ai.generation.duration_ms": aiDuration,
  // Executor pipeline latency (issue #2289). See the registration above for
  // why these are runtime histograms rather than DB-sourced gauges.
  "executor.dispatch.latency_ms": executorDispatchLatency,
  "executor.execution.latency_ms": executorExecutionLatency,
  "executor.broadcast.latency_ms": executorBroadcastLatency,
};

const counterMap: Record<string, Counter> = {
  "executor.broadcasts.total": executorBroadcastsTotal,
  "executor.broadcast.write_failures.total":
    executorBroadcastWriteFailuresTotal,
  "plugin.invocations.total": pluginInvocations,
  "workflow.executions.started.total": workflowExecutionsStartedTotal,
  "db.query.slow_count": slowQueries,
  "sponsorship.transactions.total": sponsorshipTransactions,
  "sponsorship.gas_used.total": sponsorshipGasUsed,
  "sponsorship.gas_cost_usd_micro.total": sponsorshipGasCostUsdMicro,
  // Billing lifecycle counters
  "billing.subscription.created": billingSubscriptionCreated,
  "billing.trial.started": billingTrialStarted,
  "billing.trial.converted": billingTrialConverted,
  "billing.subscription.updated": billingSubscriptionUpdated,
  "billing.subscription.canceled": billingSubscriptionCanceled,
  "billing.subscription.plan_changed": billingSubscriptionPlanChanged,
  "billing.invoice.paid": billingInvoicePaid,
  "billing.invoice.failed": billingInvoiceFailed,
  "billing.overage.charged": billingOverageCharged,
  // KEEP-612: see safeFetchBlocks definition above for rationale.
  "safe_fetch.blocks.total": safeFetchBlocks,
  "ratelimit.mcp.degraded.total": mcpRateLimitDegraded,
  "protocol.alias.redirect.total": protocolAliasRedirects,
  "executor.warm_pool.claims.total": executorWarmPoolClaimsTotal,
};

const errorCounterMap: Record<string, Counter> = {
  "plugin.action.errors": pluginErrors,
  "api.errors.total": apiErrors,
  // User-caused errors
  "errors.user.validation.total": userValidationErrors,
  "errors.user.configuration.total": userConfigurationErrors,
  "errors.user.authorization.total": userAuthorizationErrors,
  "errors.external.service.total": externalServiceErrors,
  "errors.network.rpc.total": networkRpcErrors,
  "errors.transaction.blockchain.total": transactionBlockchainErrors,
  // System-caused errors
  "errors.system.database.total": systemDatabaseErrors,
  "errors.system.provider.total": systemProviderErrors,
  "errors.system.auth.total": systemAuthErrors,
  "errors.system.infrastructure.total": systemInfrastructureErrors,
  "errors.system.workflow_engine.total": systemWorkflowEngineErrors,
};

const gaugeMap: Record<string, Gauge> = {
  "db.pool.utilization": dbPoolUtilization,
  "workflow.queue.depth": workflowQueueDepth,
  "workflow.concurrent.count": workflowConcurrent,
  "user.active.daily": activeUsers,
  "executor.warm_pool.ready": executorWarmPoolReady,
  "executor.warm_pool.starting": executorWarmPoolStarting,
};

/**
 * Convert labels to Prometheus-compatible format
 * Prometheus labels must be strings and use snake_case
 */
function sanitizeLabels(labels?: MetricLabels): Record<string, string> {
  if (!labels) {
    return {};
  }

  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    // Convert to snake_case if needed
    const snakeKey = key.replace(/([A-Z])/g, "_$1").toLowerCase();
    sanitized[snakeKey] = String(value);
  }
  return sanitized;
}

/**
 * Prometheus Metrics Collector
 */
export const prometheusMetricsCollector: MetricsCollector = {
  recordLatency(name: string, durationMs: number, labels?: MetricLabels): void {
    // Silently skip DB-sourced metrics (populated via updateDbMetrics)
    if (dbSourcedMetrics.has(name)) {
      return;
    }
    const histogram = histogramMap[name];
    if (histogram) {
      histogram.observe(sanitizeLabels(labels), durationMs);
    } else {
      logWarn(`[Prometheus] Unknown latency metric: ${name}`);
    }
  },

  incrementCounter(name: string, labels?: MetricLabels, value = 1): void {
    // Silently skip DB-sourced metrics (populated via updateDbMetrics)
    if (dbSourcedMetrics.has(name)) {
      return;
    }
    const counter = counterMap[name];
    if (counter) {
      counter.inc(sanitizeLabels(labels), value);
    } else {
      logWarn(`[Prometheus] Unknown counter metric: ${name}`);
    }
  },

  recordError(
    name: string,
    error: Error | ErrorContext,
    labels?: MetricLabels
  ): void {
    recordErrorCounter(name, error, labels);
  },

  recordWarning(
    name: string,
    error: Error | ErrorContext,
    labels?: MetricLabels
  ): void {
    // Same Prometheus counter as recordError; severity distinction lives in logs.
    recordErrorCounter(name, error, labels);
  },

  setGauge(name: string, value: number, labels?: MetricLabels): void {
    // Silently skip DB-sourced metrics (populated via updateDbMetrics)
    if (dbSourcedMetrics.has(name)) {
      return;
    }
    const gauge = gaugeMap[name];
    if (gauge) {
      gauge.set(sanitizeLabels(labels), value);
    } else {
      logWarn(`[Prometheus] Unknown gauge metric: ${name}`);
    }
  },
};

function recordErrorCounter(
  name: string,
  error: Error | ErrorContext,
  labels?: MetricLabels
): void {
  if (dbSourcedMetrics.has(name)) {
    return;
  }
  const counter = errorCounterMap[name];
  if (!counter) {
    logWarn(`[Prometheus] Unknown error metric: ${name}`);
    return;
  }
  const sanitized = sanitizeLabels(labels);
  if ("code" in error && error.code) {
    sanitized.error_type = error.code;
  } else if (error instanceof Error) {
    sanitized.error_type = error.name || "Error";
  } else {
    sanitized.error_type = "UnknownError";
  }
  const errorLabels = filterLabelsForMetric(name, counter, sanitized);
  try {
    counter.inc(errorLabels);
  } catch (err) {
    // Defense-in-depth: if filtering missed something or prom-client rejects
    // the label set for any other reason, never let metrics break the
    // user-facing operation that called us.
    logSystemWarn(
      ErrorCategory.INFRASTRUCTURE,
      `[Prometheus] Failed to record error counter ${name}`,
      err
    );
  }
}

/**
 * Update hub vote gauges from database stats.
 * Extracted from updateDbMetrics to reduce cognitive complexity.
 */
function updateHubVoteMetrics(voteStats: {
  totalUpvotes: number;
  totalDownvotes: number;
  topWorkflows: { workflowId: string; score: number }[];
  mostClonedWorkflows: { workflowId: string; cloneCount: number }[];
  topVoters: { userId: string; voteCount: number }[];
}): void {
  hubVotesTotal.set({ direction: "upvote" }, voteStats.totalUpvotes);
  hubVotesTotal.set({ direction: "downvote" }, voteStats.totalDownvotes);

  hubWorkflowScore.reset();
  for (const wf of voteStats.topWorkflows) {
    hubWorkflowScore.set({ workflow_id: wf.workflowId }, wf.score);
  }

  hubWorkflowClones.reset();
  for (const wf of voteStats.mostClonedWorkflows) {
    hubWorkflowClones.set({ workflow_id: wf.workflowId }, wf.cloneCount);
  }

  hubUserVotesTotal.reset();
  for (const voter of voteStats.topVoters) {
    hubUserVotesTotal.set({ user_id: voter.userId }, voter.voteCount);
  }
}

// Duration histogram bucket boundaries in milliseconds
const WORKFLOW_DURATION_BUCKETS = [
  100, 250, 500, 1000, 2000, 5000, 10_000, 30_000,
];
const STEP_DURATION_BUCKETS = [50, 100, 250, 500, 1000, 2000, 5000];

// Module-level TTL cache for updateDbMetrics. The scrape path runs ~35
// aggregate queries (including unindexed seq scans over workflow_executions
// and workflow_execution_logs) and the ServiceMonitor scrapes every 30s per
// pod. Without this cache, each pod hits the DB on every scrape; with it,
// concurrent scrapes share an in-flight refresh and back-to-back scrapes
// within DB_METRICS_CACHE_TTL_MS reuse the prior result.
//
// Set DB_METRICS_CACHE_TTL_MS=0 to disable the cache (refresh on every call).
const DEFAULT_DB_METRICS_CACHE_TTL_MS = 60_000;

function getDbMetricsCacheTtlMs(): number {
  const raw = process.env.DB_METRICS_CACHE_TTL_MS;
  if (raw === undefined || raw === "") {
    return DEFAULT_DB_METRICS_CACHE_TTL_MS;
  }
  // Use Number() (not parseInt) so trailing junk like "60s" or "60000abc"
  // is rejected outright instead of silently parsed as 60 / 60000. A
  // malformed env var that silently degrades to the wrong TTL is harder
  // to notice than one that falls back to the documented default.
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_DB_METRICS_CACHE_TTL_MS;
}

type DbMetricsCacheEntry = {
  // Monotonic timestamps from performance.now(), not Date.now() — wall
  // clock can step backwards on NTP adjustments and invalidate the
  // TTL math. performance.now() is process-monotonic.
  startedAt: number;
  completedAt: number | null;
  promise: Promise<void>;
};

let lastDbMetricsRefresh: DbMetricsCacheEntry | null = null;

// Per-pod observability for the cache itself. Without these, the only
// post-deploy signal for whether the cache is working is the indirect
// "DB CPU went down" reading on CloudWatch. The two counters split cache
// lookup outcomes (every updateDbMetrics call) from refresh outcomes
// (every actual DB round-trip) so PromQL can express both
// "cache hit rate" and "refresh failure rate" cleanly.
const dbMetricsCacheLookupsTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_db_metrics_cache_lookups_total",
  "Outcomes of /api/metrics/db cache lookups (per pod)",
  ["result"]
);

const dbMetricsRefreshTotal = getOrCreateCounter(
  apiRegistry,
  "keeperhub_db_metrics_refresh_total",
  "Outcomes of /api/metrics/db DB round-trips (per pod)",
  ["outcome"]
);

/**
 * Reset the cache. Test-only — throws if called outside NODE_ENV=test.
 * Exported because tests need to clear the module-level state between
 * cases. Gated so production code that accidentally calls it fails loud
 * instead of silently invalidating the cache mid-flight.
 */
export function __resetDbMetricsCacheForTest(): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      "__resetDbMetricsCacheForTest is test-only; do not call in production"
    );
  }
  lastDbMetricsRefresh = null;
}

/**
 * Update DB-sourced metrics from database.
 *
 * Wraps the underlying refresh in a per-process TTL cache so two scrapes
 * within the TTL share one DB round-trip. Concurrent callers during an
 * in-flight refresh receive the same promise, even past the TTL — this
 * prevents the cache from amplifying load when a refresh under DB stress
 * takes longer than the TTL itself. Once the refresh completes, TTL is
 * measured from completion. On rejection the cache slot is cleared so the
 * next caller retries instead of seeing a stale failure.
 */
export function updateDbMetrics(): Promise<void> {
  const ttl = getDbMetricsCacheTtlMs();
  if (ttl <= 0) {
    dbMetricsCacheLookupsTotal.inc({ result: "disabled" });
    // No caching, but still swallow so the route doesn't 500. The inner
    // refresh already logged the error before rethrowing.
    return refreshDbMetricsNow().then(
      () => {
        dbMetricsRefreshTotal.inc({ outcome: "success" });
      },
      () => {
        dbMetricsRefreshTotal.inc({ outcome: "error" });
        // Already logged inside refreshDbMetricsNow.
      }
    );
  }
  if (lastDbMetricsRefresh) {
    // In-flight: share the promise regardless of TTL to avoid starting a
    // second concurrent refresh when the first hasn't finished yet.
    if (lastDbMetricsRefresh.completedAt === null) {
      dbMetricsCacheLookupsTotal.inc({ result: "in_flight_dedup" });
      return lastDbMetricsRefresh.promise;
    }
    // Completed: serve cached if within TTL of completion (not start).
    if (performance.now() - lastDbMetricsRefresh.completedAt < ttl) {
      dbMetricsCacheLookupsTotal.inc({ result: "hit" });
      return lastDbMetricsRefresh.promise;
    }
  }
  dbMetricsCacheLookupsTotal.inc({ result: "miss" });
  const raw = refreshDbMetricsNow();
  // Public promise swallows so the metrics endpoint doesn't 500.
  const wrapped = raw.catch(() => {
    // Already logged inside refreshDbMetricsNow.
  });
  const entry: DbMetricsCacheEntry = {
    startedAt: performance.now(),
    completedAt: null,
    promise: wrapped,
  };
  lastDbMetricsRefresh = entry;
  // Combined settle handler in two-arg form: stamps completion on success
  // so subsequent TTL checks measure from there, and evicts the slot on
  // failure so the next scrape retries instead of holding a poisoned
  // entry. The two-arg form avoids creating an orphan rejected promise
  // (which would surface as an unhandled rejection). The trailing .catch
  // guards against the settle callbacks themselves throwing (e.g. if
  // prom-client is in a bad state), which would otherwise produce a second
  // unhandled rejection from the returned promise.
  raw
    .then(
      () => {
        entry.completedAt = performance.now();
        dbMetricsRefreshTotal.inc({ outcome: "success" });
      },
      () => {
        if (lastDbMetricsRefresh === entry) {
          lastDbMetricsRefresh = null;
        }
        dbMetricsRefreshTotal.inc({ outcome: "error" });
      }
    )
    .catch(() => {
      // settle callback threw; counters are best-effort
    });
  return wrapped;
}

async function refreshDbMetricsNow(): Promise<void> {
  try {
    // Dynamic import to avoid circular dependencies
    const {
      getWorkflowStatsFromDb,
      getLastFinishedExecutionAgeSecondsFromDb,
      getUnconfirmedExecutionCountsFromDb,
      getExecutionRetentionStatsFromDb,
      getStuckPendingTransactionCountsFromDb,
      getWorkflowErrorsByWorkflowFromDb,
      getSystemErrorsByCategoryFromDb,
      getStepStatsFromDb,
      getDailyActiveUsersFromDb,
      getUserStatsFromDb,
      getOrgStatsFromDb,
      getWorkflowDefinitionStatsFromDb,
      getScheduleStatsFromDb,
      getIntegrationStatsFromDb,
      getInfraStatsFromDb,
      getUserListFromDb,
      getOrgListFromDb,
      getVoteStatsFromDb,
      getBillingStatsFromDb,
      getBundleOpsStateFromDb,
    } = await import("../db-metrics");
    const [
      workflowStats,
      lastFinishedAgeSeconds,
      unconfirmedCounts,
      retentionStats,
      stuckPendingTxCounts,
      errorsByWorkflow,
      systemErrorsByCategoryRows,
      stepStats,
      dailyActiveUsers,
      userStats,
      orgStats,
      workflowDefStats,
      scheduleStats,
      integrationStats,
      infraStats,
      userList,
      orgList,
      voteStats,
      billingStats,
      bundleOpsState,
    ] = await Promise.all([
      getWorkflowStatsFromDb(),
      getLastFinishedExecutionAgeSecondsFromDb(),
      getUnconfirmedExecutionCountsFromDb(),
      getExecutionRetentionStatsFromDb(),
      getStuckPendingTransactionCountsFromDb(),
      getWorkflowErrorsByWorkflowFromDb(),
      getSystemErrorsByCategoryFromDb(),
      getStepStatsFromDb(),
      getDailyActiveUsersFromDb(),
      getUserStatsFromDb(),
      getOrgStatsFromDb(),
      getWorkflowDefinitionStatsFromDb(),
      getScheduleStatsFromDb(),
      getIntegrationStatsFromDb(),
      getInfraStatsFromDb(),
      getUserListFromDb(),
      getOrgListFromDb(),
      getVoteStatsFromDb(),
      getBillingStatsFromDb(),
      getBundleOpsStateFromDb(),
    ]);

    // Update workflow execution counts per (status, org_slug, error_type).
    // Reset before populating so series for orgs that no longer have executions
    // in a given bucket clear out instead of going stale.
    workflowExecutionsTotal.reset();
    for (const row of workflowStats.executionsByStatusAndOrgSlug) {
      workflowExecutionsTotal.set(
        {
          status: row.status,
          org_slug: row.orgSlug,
          error_type: row.errorType,
        },
        row.count
      );
    }

    // KEEP-855: only set the finished-age gauge when we have a real value.
    // On null (empty table or query error) leave it untouched so Prometheus
    // staleness / the alert's no_data_state governs instead of a misleading 0.
    if (lastFinishedAgeSeconds !== null) {
      workflowExecutionsFinishedAgeSeconds.set(lastFinishedAgeSeconds);
    }

    // Same null handling: on a query error keep the last real backlog size
    // rather than reporting an empty one.
    if (unconfirmedCounts !== null) {
      executionsUnconfirmed.set(
        { kind: "workflow" },
        unconfirmedCounts.workflow
      );
      executionsUnconfirmed.set({ kind: "direct" }, unconfirmedCounts.direct);
    }

    // Same null handling again: on a query error keep the last real reading
    // rather than reporting a table that suddenly holds nothing.
    if (retentionStats !== null) {
      if (retentionStats.oldestLogAgeSeconds !== null) {
        executionLogOldestAgeSeconds.set(retentionStats.oldestLogAgeSeconds);
      }
      executionTableBytes.set(
        { table: "workflow_execution_logs" },
        retentionStats.logTableBytes
      );
      executionTableBytes.set(
        { table: "workflow_executions" },
        retentionStats.executionTableBytes
      );
    }

    // Reset before populating so a chain that has drained its
    // backlog goes back to reporting nothing rather than pinning its last
    // non-zero value forever. On a query error skip the reset entirely and
    // keep the previous reading, matching the null handling above.
    if (stuckPendingTxCounts !== null) {
      web3PendingTransactionsStuck.reset();
      for (const row of stuckPendingTxCounts) {
        web3PendingTransactionsStuck.set(
          { chain_id: String(row.chainId) },
          row.count
        );
      }
    }

    // On a query error keep the last reading, as above.
    if (bundleOpsState !== null) {
      for (const [name, off] of Object.entries(bundleOpsState.switches)) {
        platformSwitchOff.set({ switch: name }, off ? 1 : 0);
      }
      builderCoverageMeasuredAgeSeconds.reset();
      for (const row of bundleOpsState.coverageAges) {
        builderCoverageMeasuredAgeSeconds.set(
          { chain_id: String(row.chainId) },
          row.ageSeconds
        );
      }
    }

    // KEEP-545: the per-org error gauge that used to live here was removed.
    // See `keeperhub_workflow_execution_errors_created_total` (per-pod
    // counter incremented at finalization time) for the replacement.

    // TECH-48: per-workflow error counts for managed orgs. Reset before
    // populating so a workflow that no longer has errors in a bucket clears
    // out instead of pinning a stale value.
    workflowErrorsByWorkflow.reset();
    for (const row of errorsByWorkflow) {
      workflowErrorsByWorkflow.set(
        {
          workflow_id: row.workflowId,
          org_slug: row.orgSlug,
          error_type: row.errorType,
        },
        row.count
      );
    }

    // TECH-6544: errored executions per (error_category, error_type),
    // platform-wide. Reset before populating so a category that no longer has
    // errors in the window clears out instead of pinning a stale value.
    systemErrorsByCategory.reset();
    for (const row of systemErrorsByCategoryRows) {
      systemErrorsByCategory.set(
        {
          error_category: row.errorCategory,
          error_type: row.errorType,
        },
        row.count
      );
    }

    // Update workflow duration histogram buckets
    for (let i = 0; i < WORKFLOW_DURATION_BUCKETS.length; i++) {
      workflowDurationBucket.set(
        { le: String(WORKFLOW_DURATION_BUCKETS[i]) },
        workflowStats.durationBuckets[i] ?? 0
      );
    }
    // +Inf bucket (all observations)
    workflowDurationBucket.set(
      { le: "+Inf" },
      workflowStats.durationBuckets[WORKFLOW_DURATION_BUCKETS.length] ??
        workflowStats.durationCount
    );

    // Update workflow duration sum and count
    workflowDurationSum.set(workflowStats.durationSum);
    workflowDurationCount.set(workflowStats.durationCount);

    // Update step execution counts by status and type
    // Reset label-based gauges to clear stale step types before repopulating
    stepExecutionsTotal.reset();
    stepErrorsTotal.reset();
    for (const [stepType, counts] of Object.entries(stepStats.countsByType)) {
      stepExecutionsTotal.set(
        { step_type: stepType, status: "success" },
        counts.success
      );
      stepExecutionsTotal.set(
        { step_type: stepType, status: "error" },
        counts.error
      );
      // Update step errors for this type
      stepErrorsTotal.set({ step_type: stepType }, counts.error);
    }

    // Update step duration histogram buckets
    for (let i = 0; i < STEP_DURATION_BUCKETS.length; i++) {
      stepDurationBucket.set(
        { le: String(STEP_DURATION_BUCKETS[i]) },
        stepStats.durationBuckets[i] ?? 0
      );
    }
    // +Inf bucket
    stepDurationBucket.set(
      { le: "+Inf" },
      stepStats.durationBuckets[STEP_DURATION_BUCKETS.length] ??
        stepStats.durationCount
    );

    // Update step duration sum and count
    stepDurationSum.set(stepStats.durationSum);
    stepDurationCount.set(stepStats.durationCount);

    // Update saturation gauges from DB
    workflowQueueDepth.set(workflowStats.totalPending);
    workflowConcurrent.set(workflowStats.totalRunning);
    activeUsers.set(dailyActiveUsers);

    // Update user metrics from DB
    userTotal.set(userStats.total);
    userVerified.set(userStats.verified);
    userAnonymous.set(userStats.anonymous);
    userWithWorkflows.set(userStats.withWorkflows);
    userWithIntegrations.set(userStats.withIntegrations);

    // Update user info gauge (one series per user)
    userInfo.reset();
    for (const user of userList) {
      userInfo.set(
        {
          email: user.email,
          name: user.name,
          verified: String(user.verified),
          created_at: user.createdAt.toISOString(),
        },
        1
      );
    }

    // Update organization metrics from DB
    orgTotal.set(orgStats.total);
    orgMembersTotal.set(orgStats.membersTotal);
    // Reset label-based gauge to clear stale roles before repopulating
    orgMembersByRole.reset();
    for (const [role, count] of Object.entries(orgStats.membersByRole)) {
      orgMembersByRole.set({ role }, count);
    }
    orgInvitationsPending.set(orgStats.invitationsPending);
    orgWithWorkflows.set(orgStats.withWorkflows);

    // Update org info gauge (one series per org). plan + billing_status are
    // populated from the LEFT JOIN on organization_subscriptions in
    // getOrgListFromDb so the Organization Directory table panel can render
    // both columns from this single gauge.
    orgInfo.reset();
    for (const org of orgList) {
      orgInfo.set(
        {
          org_name: org.name,
          slug: org.slug,
          plan: org.plan,
          tier: org.tier ?? "",
          billing_status: org.billingStatus,
        },
        1
      );
    }

    // Update billing-aware metrics
    orgTotalByPlan.reset();
    for (const entry of billingStats.orgsByPlan) {
      orgTotalByPlan.set(
        {
          plan: entry.plan,
          tier: entry.tier ?? "",
          billing_status: entry.billingStatus,
        },
        entry.count
      );
    }

    billingTrialsByOutcome.reset();
    for (const entry of billingStats.trialsByOutcome ?? []) {
      billingTrialsByOutcome.set({ outcome: entry.outcome }, entry.count);
    }

    orgExecutions30d.reset();
    orgExecutionsMonth.reset();
    orgPlanUsageRatio.reset();
    for (const row of billingStats.orgsExecutions) {
      const labels = { org_slug: row.orgSlug };
      orgExecutions30d.set(labels, row.exec30d);
      orgExecutionsMonth.set(labels, row.execMonth);
      // Unlimited plan (enterprise) -> ratio 0 to avoid alerting noise.
      // Limit of 0 is treated the same way to avoid divide-by-zero.
      const ratio = row.monthlyLimit > 0 ? row.execMonth / row.monthlyLimit : 0;
      orgPlanUsageRatio.set(labels, ratio);
    }

    mrrUsdCents.reset();
    for (const entry of billingStats.mrrCentsByPlan) {
      mrrUsdCents.set(
        {
          plan: entry.plan,
          tier: entry.tier ?? "",
          billing_status: entry.billingStatus,
        },
        entry.cents
      );
    }
    mrrUsdCentsTotal.set(billingStats.mrrCentsTotal);

    // Update workflow definition metrics from DB
    workflowTotal.set(workflowDefStats.total);
    workflowByVisibility.set({ visibility: "public" }, workflowDefStats.public);
    workflowByVisibility.set(
      { visibility: "private" },
      workflowDefStats.private
    );
    workflowAnonymous.set(workflowDefStats.anonymous);

    // Update schedule metrics from DB
    scheduleTotal.set(scheduleStats.total);
    scheduleEnabled.set(scheduleStats.enabled);
    // Reset label-based gauge to clear stale statuses before repopulating
    scheduleByLastStatus.reset();
    for (const [status, count] of Object.entries(scheduleStats.byLastStatus)) {
      scheduleByLastStatus.set({ status }, count);
    }

    // Update integration metrics from DB
    integrationTotal.set(integrationStats.total);
    integrationManaged.set(integrationStats.managed);
    // Reset label-based gauge to clear stale types before repopulating
    integrationByType.reset();
    for (const [type, count] of Object.entries(integrationStats.byType)) {
      integrationByType.set({ type }, count);
    }

    // Update infrastructure metrics from DB
    apiKeyTotal.set(infraStats.apiKeysTotal);
    chainTotal.set(infraStats.chainsTotal);
    chainEnabled.set(infraStats.chainsEnabled);
    walletTotal.set(infraStats.walletsTotal);
    sessionActive.set(infraStats.sessionsActive);

    updateHubVoteMetrics(voteStats);
  } catch (error) {
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[Prometheus] Failed to update DB metrics",
      error
    );
    // Propagate so the TTL cache wrapper evicts the failed entry instead
    // of pinning it; updateDbMetrics() catches before returning to callers,
    // preserving the previous "metrics endpoint never 500s" behavior.
    throw error;
  }
}

/**
 * Get all metrics in Prometheus format (backward compat: /api/metrics)
 */
export async function getPrometheusMetrics(): Promise<string> {
  const merged = Registry.merge([dbRegistry, apiRegistry]);
  return await merged.metrics();
}

/**
 * Get DB-sourced metrics only (/api/metrics/db)
 */
export async function getDbMetrics(): Promise<string> {
  return await dbRegistry.metrics();
}

const initializedChains = new Set<string>();

/**
 * Initialize RPC health gauges for all enabled chains so they appear in
 * Grafana immediately (with healthy/0 defaults) instead of only after
 * first traffic. Each chain is initialized at most once per pod lifetime.
 */
async function initRpcMetricsForAllChains(): Promise<void> {
  if (initializedChains.size > 0) {
    return;
  }

  try {
    const { getEnabledChainNamesFromDb } = await import("../db-metrics");
    const chainNames = await getEnabledChainNamesFromDb();

    for (const chain of chainNames) {
      rpcHealthState.labels({ chain }).inc(0);
      rpcCurrentProvider.labels({ chain }).inc(0);
      // Initialize per-operation counters so both read/write appear in Grafana
      for (const operation of ["read", "write", "preflight"]) {
        rpcPrimaryAttempts.labels({ chain, operation }).inc(0);
        rpcPrimaryFailures.labels({ chain, operation }).inc(0);
      }
      initializedChains.add(chain);
    }
  } catch {
    // Non-fatal: metrics will still populate on first RPC traffic
  }
}

/**
 * Get API-process metrics only (/api/metrics/api)
 */
export async function getApiProcessMetrics(): Promise<string> {
  await initRpcMetricsForAllChains();
  const { startRpcHealthProbe } = await import("../rpc-health-probe");
  startRpcHealthProbe();

  const { startDbConnectivityProbe } = await import("../db-connectivity-probe");
  startDbConnectivityProbe();

  const { startProcessMemorySampler, updateProcessMemoryGauges } = await import(
    "../instrumentation/process-memory"
  );
  startProcessMemorySampler();
  updateProcessMemoryGauges();

  return await apiRegistry.metrics();
}

/**
 * Get content type for Prometheus metrics
 */
export function getPrometheusContentType(): string {
  return dbRegistry.contentType;
}

/**
 * RPC failover metric accessors for the RPC metrics bridge
 */
export const rpcMetrics = {
  primaryAttempts: rpcPrimaryAttempts,
  primaryFailures: rpcPrimaryFailures,
  fallbackAttempts: rpcFallbackAttempts,
  fallbackFailures: rpcFallbackFailures,
  failoverEvents: rpcFailoverEvents,
  recoveryEvents: rpcRecoveryEvents,
  bothFailedEvents: rpcBothFailedEvents,
  currentProvider: rpcCurrentProvider,
  healthState: rpcHealthState,
  latency: rpcLatency,
  errorsByType: rpcErrorsByType,
};

export const rpcProbeMetrics = {
  up: rpcProbeUp,
  latency: rpcProbeLatency,
  errorsTotal: rpcProbeErrorsTotal,
  lastSuccess: rpcProbeLastSuccess,
};

export const dbProbeMetrics = {
  up: dbProbeUp,
  latency: dbProbeLatency,
  failures: dbProbeFailures,
  lastSuccess: dbProbeLastSuccess,
};

/**
 * Process memory gauge accessors for the process-memory sampler.
 *
 * These stay out of gaugeMap on purpose. gaugeMap serves the
 * setGauge(name, value) collector interface, which routes through the console
 * collector as well; these gauges are written directly by the sampler and have
 * no console-mode equivalent.
 */
export const processMemoryMetrics = {
  rss: processMemoryRss,
  heapUsed: processMemoryHeapUsed,
  external: processMemoryExternal,
  arrayBuffers: processMemoryArrayBuffers,
  rssPeak: processMemoryRssPeak,
  heapUsedPeak: processMemoryHeapUsedPeak,
  externalPeak: processMemoryExternalPeak,
  arrayBuffersPeak: processMemoryArrayBuffersPeak,
  cgroupCurrent: containerMemoryCurrent,
  cgroupPeak: containerMemoryPeak,
  cgroupLimit: containerMemoryLimit,
  cgroupOomKills: containerMemoryOomKills,
};

/**
 * Workflow terminal counter accessors for the runner-pod metric shipping
 * bridge (keeperhub-executor/lib/metrics-shipping.ts). In isolated (k8s-job)
 * execution mode the workflow engine finalizes executions inside ephemeral
 * runner pods whose registry is never scraped, so increments to these
 * counters must be shipped to the long-lived executor to be visible to
 * Prometheus.
 */
export const workflowCounterMetrics = {
  executionErrorsCreated: workflowExecutionErrorsCreated,
  executionsFinished: workflowExecutionsFinished,
};
