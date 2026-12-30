/**
 * Analytics Dashboard Types
 *
 * Unified types for the analytics dashboard that normalize
 * workflow_executions and direct_executions into a single view.
 */

import type { TransactionHashEntry } from "@/lib/db/schema";
import type { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import type { RpcEndpointUsage, RpcOrigin } from "@/lib/rpc/engine/types";
import type { SkipReason } from "@/lib/workflow/executor/run-outcome-keys";
import type { WaitingRunInfo } from "@/lib/workflow/executor/waiting-runs";
import type { StartType } from "@/lib/workflow/start-type";
import type { RunTimes } from "@/lib/workflow/startup-times";

export type { TransactionHashEntry } from "@/lib/db/schema";

export type TimeRange = "1h" | "24h" | "7d" | "30d" | "custom";

export type RunSource = "workflow" | "direct";

export type DirectType =
  | "transfer"
  | "contract-call"
  | "check-and-execute"
  | "gas-top-up";

export type UnifiedStatus =
  | "pending"
  | "running"
  | "success"
  | "error"
  | "skipped"
  | "not_landed"
  | "cancelled"
  | "completed"
  | "failed";

export type NormalizedStatus =
  | "pending"
  | "running"
  | "success"
  | "error"
  | "system_error"
  | "external_error"
  // A provider KeeperHub runs on failed (managed RPC, wallet custody, gas
  // sponsorship). Stored as system_error or error, told apart by error_type.
  | "provider_error"
  // Did not start: refused (over the plan limit, a gated action, an unpaid
  // pay-as-you-go charge) or skipped behind a live run. Its own status so it stays out of the error count and
  // the success-rate denominator.
  | "skipped"
  // Ran, but a bundle in it was not seen in its target blocks: neither a success nor an error.
  | "not_landed"
  | "cancelled";

/** The times are missing only in an answer from a server older than this page. */
export type UnifiedRun = Partial<RunTimes> & {
  id: string;
  source: RunSource;
  status: NormalizedStatus;
  startedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  workflowId: string | null;
  workflowName: string | null;
  /** True when the run's workflow was deleted; the run itself stays listed. */
  workflowDeleted?: boolean;
  directType: DirectType | null;
  network: string | null;
  /**
   * Distinct networks (chain ids) the run's steps targeted - not only the ones
   * it produced on-chain writes on. A run that fails before broadcast still
   * names its chain here, which is the point: a chainless failed run is
   * unattributable in the audit trail. The widening is visible on mixed-chain
   * runs, where a read-only step on another chain now joins the list.
   */
  networks: string[];
  /**
   * The subset of `networks` the run actually spent gas on. Distinct from
   * `networks` because the runs table asks two different questions of the same
   * run: which chains it touched (the Network column) and which chains its gas
   * landed on (the Gas cell, which can only render an amount when that is one
   * chain - two chains' native tokens do not add).
   */
  gasNetworks: string[];
  /** Total native gas cost (wei) sponsored across the run's transactions. */
  gasCostWei: string | null;
  /**
   * KEEP-470: Ordered list of on-chain writes the run recorded.
   *
   * Workflow runs surface every tx-producing node's hash in submission order;
   * direct runs surface their single hash as a one-element array (so consumers
   * can render workflow + direct runs through the same code path). Empty
   * array means the run produced no on-chain writes (or, for workflows
   * that finalized before this migration, the column hasn't been backfilled).
   */
  transactionHashes: TransactionHashEntry[];
  gasUsedWei: string | null;
  totalSteps: number | null;
  completedSteps: number | null;
  error: string | null;
  errorCode: string | null;
  errorType: ExecutionErrorType | null;
  errorCategory: string | null;
  /** On a failed workflow run that set off a failure alert. */
  alert?: RunAlert;
  /** Why a skipped workflow run was skipped (waiting, in flight, while running). */
  skipReason?: SkipReason | null;
  /** A waiting run's Not before and blocks; absent otherwise. */
  waiting?: WaitingRunInfo | null;
  /** A skipped-while-running row's folded dispatches. */
  refusals?: number | null;
};

/** The failure alert a run set off: when, on which methods, and how it went. */
export type RunAlert = {
  sentAt: string;
  channels: string[];
  state: "delivered" | "sending" | "failed";
};

export type AnalyticsSummary = {
  totalRuns: number;
  successCount: number;
  errorCount: number;
  cancelledCount: number;
  skippedCount: number;
  notLandedCount: number;
  successRate: number;
  avgDurationMs: number | null;
  /** Every wei the runs burned over the range, sponsored gas included. */
  totalGasWei: string;
  /**
   * The sponsored portion of `totalGasWei`, in wei, read from the gas-credit
   * ledger and scoped to the same runs. A subset, NOT a disjoint figure: the
   * Gas Spent KPI renders `totalGasWei` as the headline and derives the
   * wallet-paid share by subtracting this. Adding the two double counts.
   */
  sponsoredGasWei: string;
  activeRuns: number;
  previousPeriod: {
    totalRuns: number;
    successCount: number;
    errorCount: number;
    cancelledCount: number;
    skippedCount: number;
    notLandedCount: number;
    avgDurationMs: number | null;
    totalGasWei: string;
    sponsoredGasWei: string;
  } | null;
};

export type TimeSeriesBucket = {
  timestamp: string;
  success: number;
  error: number;
  cancelled: number;
  skipped: number;
  notLanded: number;
  pending: number;
  running: number;
};

/**
 * Buckets plus the width each one covers, so the chart can label them at the
 * granularity they were actually aggregated at.
 */
export type TimeSeriesResponse = {
  buckets: TimeSeriesBucket[];
  intervalMs: number;
};

export type NetworkBreakdown = {
  network: string;
  totalGasWei: string;
  executionCount: number;
  successCount: number;
  errorCount: number;
};

/**
 * Server-side filters the runs listing accepts. Every dimension is a set, so a
 * reader can hold several values of one dimension open at once (all three error
 * statuses, two networks). Values inside a dimension OR together; the
 * dimensions AND together.
 */
/**
 * How a run's on-chain cost was met. "sponsored" is a run with a leg KeeperHub
 * covered from gas credit; "wallet" is a run that spent more than the credit
 * covered, so the org's own funds paid for part of it; "free" is a run that
 * only read, or never reached a broadcast.
 *
 * Sponsored and wallet deliberately overlap. A run that starts sponsored and
 * falls back to direct signing genuinely is both, and filing it under only one
 * would hide it from the other filter.
 */
export type GasSpend = "sponsored" | "wallet" | "free";

export type RunQueryFilters = {
  statuses?: NormalizedStatus[];
  gas?: GasSpend[];
  sources?: RunSource[];
  networks?: string[];
  /**
   * Which endpoints served the run's RPC calls: an `RpcOrigin` for any of the
   * organization's endpoints or KeeperHub's, or one config's id.
   */
  rpcEndpoints?: string[];
  /** Inclusive lower bound on run duration, in milliseconds. */
  durationMinMs?: number;
  /** Exclusive upper bound on run duration, in milliseconds. */
  durationMaxMs?: number;
  /** Any of these; a run that has not started counts as its setting. */
  startTypes?: StartType[];
  /** Runs with Low latency on that got Standard latency. With `startTypes`, either. */
  lowLatencyMissed?: boolean;
  /** Inclusive lower and exclusive upper bound on Startup, in milliseconds. */
  startupMinMs?: number;
  startupMaxMs?: number;
  /** The same on Execution, which is not the stored duration. */
  executionMinMs?: number;
  executionMaxMs?: number;
  /** Matches a workflow name or a run id, case-insensitively. */
  search?: string;
};

/**
 * Run count per normalized status over the current window, used for the counts
 * beside each option in the status filter. Counted with every other filter
 * applied but with the status filter itself lifted, so a count answers "how
 * many rows would ticking this add", not "how many are showing now".
 */
export type StatusFacets = Partial<Record<NormalizedStatus, number>>;

/**
 * Counts for every filter dimension that offers them, each computed with its
 * own dimension lifted. Networks are keyed by the chain id a run's steps
 * recorded, and include chains a run merely touched: a filter offering only the
 * chains that spent gas hides every chain the org reads on.
 */
export type RunFacets = {
  statusCounts: StatusFacets;
  networkCounts: Record<string, number>;
  gasCounts: Partial<Record<GasSpend, number>>;
  /** Keyed like `rpcEndpoints`: an origin, or a config id. */
  rpcEndpointCounts: Record<string, number>;
  /** Names of the configs in `rpcEndpointCounts` that still exist. */
  rpcConfigNames: Record<string, string>;
  /** Runs per latency; `standard` includes the missed ones. */
  startTypeCounts: Partial<Record<StartType, number>>;
  lowLatencyMissedCount: number;
};

/**
 * Which counts a facets request wants. They are not equally cheap: status
 * counts group `workflow_executions` alone, while network and gas both reach
 * into the step logs - network to decode a chain out of JSONB, gas to run one
 * count per bucket. Only status is cheap enough to ride the dashboard's poll;
 * the other two are asked for when their dropdown is opened.
 */
export type FacetDimension = "status" | "network" | "gas" | "rpc" | "startup";

export type RunsFilters = RunQueryFilters & {
  range: TimeRange;
  cursor?: string;
  limit?: number;
  customStart?: string;
  customEnd?: string;
};

export type RunsResponse = {
  runs: UnifiedRun[];
  nextCursor: string | null;
  total: number;
  page: number;
  pageSize: number;
  /**
   * KEEP-1042: ISO instant before which this organization's step logs have been
   * removed, per the retention its plan sells. A run older than this is listed
   * with its status and duration but has no steps behind it, so the Gas and
   * Network cells and the expanded view have to say that rather than render the
   * same blank a run that never recorded anything produces.
   */
  stepLogRetentionCutoff?: string | null;
};

export type StepLog = {
  id: string;
  nodeId: string;
  nodeName: string;
  nodeType: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  error: string | null;
  iterationIndex: number | null;
  forEachNodeId: string | null;
  /** A For Each step whose iterations can have run at the same time. */
  canRunAtOnce: boolean;
  /** Chain id this step ran on, when it was an on-chain write. */
  network: string | null;
  /** Native gas cost (wei) of this step's transaction, when known. */
  gasCostWei: string | null;
  /** True when KeeperHub sponsored the gas for this step's transaction. */
  sponsored: boolean;
  /** Who operated the endpoint that served the step's RPC calls; null when none ran. */
  rpcOrigin: RpcOrigin | null;
  /** The organization config that served the step, when `rpcOrigin` is org. */
  rpcConfigId: string | null;
  /** Name of that config; null once the config has been removed. */
  rpcConfigName: string | null;
  /** True when one of the step's own calls moved from primary to fallback. */
  rpcFailedOver: boolean;
  /** Every endpoint the step's calls reached; empty for steps recorded before this was kept. */
  rpcEndpoints: RpcEndpointUsageView[];
};

/** One endpoint's share of a step's calls, with the config's current name. */
export type RpcEndpointUsageView = RpcEndpointUsage & {
  /** Null for KeeperHub endpoints and for configs since removed. */
  configName: string | null;
};

export type AnalyticsStreamEvent = {
  type: "summary" | "new-run" | "run-updated" | "heartbeat";
  data: AnalyticsSummary | UnifiedRun | { timestamp: string };
};

/** RPC request totals for one window. Latency figures are null with no requests. */
export type RpcUsageTotals = {
  requests: number;
  /** Calls an endpoint failed to answer. A contract revert is not one. */
  errors: number;
  /** Calls answered with a contract revert. */
  reverts: number;
  timeouts: number;
  rateLimited: number;
  failovers: number;
  avgLatencyMs: number | null;
  maxLatencyMs: number | null;
  wsConnects: number;
  wsReconnects: number;
  eventsReceived: number;
};

export type RpcUsageSummary = RpcUsageTotals & {
  /** Requests served by the organization's own endpoints. */
  ownRequests: number;
  /** Requests served by KeeperHub endpoints. */
  platformRequests: number;
};

export type RpcUsageBucket = {
  timestamp: string;
  ownRequests: number;
  platformRequests: number;
  errors: number;
};

/** One endpoint (an organization config, or KeeperHub) on one chain. */
export type RpcUsageBreakdownRow = RpcUsageTotals & {
  origin: RpcOrigin;
  /** Null for KeeperHub endpoints. */
  configId: string | null;
  /** Null for KeeperHub endpoints and for configs that have been removed. */
  configName: string | null;
  /** True when the row belongs to a config that no longer exists. */
  configRemoved: boolean;
  chainId: number;
  chainName: string | null;
};

/** A chain the organization serves only with its own endpoints. */
export type RpcOwnOnlyChainUsage = {
  chainId: number;
  chainName: string | null;
  /** Requests KeeperHub endpoints served on this chain in the range. */
  platformRequests: number;
};

export type RpcUsageResponse = {
  summary: RpcUsageSummary;
  /** Chains set to own RPC only, with what KeeperHub served on each. */
  ownRpcOnlyChains: RpcOwnOnlyChainUsage[];
  buckets: RpcUsageBucket[];
  intervalMs: number;
  breakdown: RpcUsageBreakdownRow[];
};

/** What a run-times request measures. */
export type RunTimesMetric = "startup" | "execution" | "total";

export type SlowestRun = {
  executionId: string;
  workflowId: string;
  workflowName: string;
  createdAt: string;
  /** The metric of this run, in milliseconds. */
  ms: number;
};

export type RunTimesBucket = {
  timestamp: string;
  runCount: number;
  /** Null when no run falls in this step. */
  averageStartupMs: number | null;
  averageExecutionMs: number | null;
  slowestRun: SlowestRun | null;
};

export type SlowestWorkflow = {
  workflowId: string;
  workflowName: string;
  runCount: number;
  averageMs: number;
  /** Null when it is not known for any of the runs; only for `execution`. */
  averageStartupMs: number | null;
  averageExecutionMs: number;
  previousAverageMs: number | null;
  previousAverageStartupMs: number | null;
  previousAverageExecutionMs: number | null;
  slowestRun: SlowestRun;
  lowLatencyRequestedCount: number;
  lowLatencyUsedCount: number;
};

/** GET /api/analytics/run-times. All lengths are exact milliseconds. */
export type RunTimesResponse = {
  metric: RunTimesMetric;
  /** The organization's first run with a recorded start. */
  recordedSince: string | null;
  runCount: number;
  averageMs: number | null;
  averageStartupMs: number | null;
  averageExecutionMs: number | null;
  /** Null while the previous period starts before `recordedSince`. */
  previousAverageMs: number | null;
  previousAverageStartupMs: number | null;
  previousAverageExecutionMs: number | null;
  slowestRun: SlowestRun | null;
  intervalMs: number;
  buckets: RunTimesBucket[];
  slowestWorkflows: SlowestWorkflow[];
  /** The last four only for `startup`, over all workflows. */
  couldUseLowLatency?: {
    runCount: number;
    averageRunnerStartMs: number | null;
  };
  neverStartedCount?: number;
  lowLatencyRequestedCount?: number;
  lowLatencyUsedCount?: number;
};
