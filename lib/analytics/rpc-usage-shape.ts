/**
 * Pure shaping for the RPC usage analytics: totals, the per-endpoint
 * breakdown, the time series and the step endpoint label. Client safe, so
 * the run details label endpoints the same way the API groups them.
 */
import {
  type RpcEndpointUsage,
  RpcOrigin,
  RpcRoutePosition,
} from "@/lib/rpc/engine/types";
import type {
  RpcEndpointUsageView,
  RpcOwnOnlyChainUsage,
  RpcUsageBreakdownRow,
  RpcUsageBucket,
  RpcUsageSummary,
  RpcUsageTotals,
} from "./types";

/** One grouped row of `organization_rpc_usage_hourly`, already numeric. */
export type RpcUsageRow = {
  bucket: string;
  origin: RpcOrigin;
  configId: string | null;
  /** Null for KeeperHub endpoints and for configs that no longer exist. */
  configName: string | null;
  chainId: number;
  chainName: string | null;
  requests: number;
  errors: number;
  reverts: number;
  timeouts: number;
  rateLimited: number;
  failovers: number;
  latencyMsSum: number;
  latencyMsMax: number;
  wsConnects: number;
  wsReconnects: number;
  eventsReceived: number;
};

export const KEEPERHUB_ENDPOINT_LABEL = "KeeperHub";
export const REMOVED_CONFIG_LABEL = "Removed endpoint";

type Accumulator = Omit<RpcUsageTotals, "avgLatencyMs" | "maxLatencyMs"> & {
  latencyMsSum: number;
  latencyMsMax: number;
};

function emptyAccumulator(): Accumulator {
  return {
    requests: 0,
    errors: 0,
    reverts: 0,
    timeouts: 0,
    rateLimited: 0,
    failovers: 0,
    latencyMsSum: 0,
    latencyMsMax: 0,
    wsConnects: 0,
    wsReconnects: 0,
    eventsReceived: 0,
  };
}

function accumulate(into: Accumulator, row: RpcUsageRow): void {
  into.requests += row.requests;
  into.errors += row.errors;
  into.reverts += row.reverts;
  into.timeouts += row.timeouts;
  into.rateLimited += row.rateLimited;
  into.failovers += row.failovers;
  into.latencyMsSum += row.latencyMsSum;
  into.latencyMsMax = Math.max(into.latencyMsMax, row.latencyMsMax);
  into.wsConnects += row.wsConnects;
  into.wsReconnects += row.wsReconnects;
  into.eventsReceived += row.eventsReceived;
}

function toTotals(acc: Accumulator): RpcUsageTotals {
  const { latencyMsSum, latencyMsMax, ...counts } = acc;
  const hasRequests = acc.requests > 0;
  return {
    ...counts,
    avgLatencyMs: hasRequests ? Math.round(latencyMsSum / acc.requests) : null,
    maxLatencyMs: hasRequests ? latencyMsMax : null,
  };
}

function isOwnEndpoint(row: { origin: RpcOrigin }): boolean {
  return row.origin === RpcOrigin.ORG;
}

export function summarizeRpcUsage(
  rows: readonly RpcUsageRow[]
): RpcUsageSummary {
  const acc = emptyAccumulator();
  let ownRequests = 0;
  for (const row of rows) {
    accumulate(acc, row);
    if (isOwnEndpoint(row)) {
      ownRequests += row.requests;
    }
  }
  return {
    ...toTotals(acc),
    ownRequests,
    platformRequests: acc.requests - ownRequests,
  };
}

function breakdownKey(row: RpcUsageRow): string {
  return `${row.origin}:${row.configId ?? ""}:${row.chainId}`;
}

/** Totals per endpoint and chain, busiest first. */
export function rpcUsageBreakdown(
  rows: readonly RpcUsageRow[]
): RpcUsageBreakdownRow[] {
  const groups = new Map<string, { first: RpcUsageRow; acc: Accumulator }>();
  for (const row of rows) {
    const key = breakdownKey(row);
    let group = groups.get(key);
    if (!group) {
      group = { first: row, acc: emptyAccumulator() };
      groups.set(key, group);
    }
    accumulate(group.acc, row);
  }
  const out: RpcUsageBreakdownRow[] = [];
  for (const { first, acc } of groups.values()) {
    const own = isOwnEndpoint(first);
    out.push({
      ...toTotals(acc),
      origin: first.origin,
      configId: own ? first.configId : null,
      configName: own ? first.configName : null,
      configRemoved: own && first.configName === null,
      chainId: first.chainId,
      chainName: first.chainName,
    });
  }
  return out.sort((a, b) => b.requests - a.requests || a.chainId - b.chainId);
}

/**
 * Requests per bucket by origin. With a skeleton every bucket in the window is
 * present; an empty skeleton (window too wide to fill) keeps only populated ones.
 */
export function rpcUsageBuckets(
  skeleton: readonly string[],
  rows: readonly RpcUsageRow[]
): RpcUsageBucket[] {
  const byTimestamp = new Map<string, RpcUsageBucket>();
  const bucketAt = (timestamp: string): RpcUsageBucket => {
    let bucket = byTimestamp.get(timestamp);
    if (!bucket) {
      bucket = { timestamp, ownRequests: 0, platformRequests: 0, errors: 0 };
      byTimestamp.set(timestamp, bucket);
    }
    return bucket;
  };
  for (const timestamp of skeleton) {
    bucketAt(timestamp);
  }
  for (const row of rows) {
    const bucket = bucketAt(new Date(row.bucket).toISOString());
    if (isOwnEndpoint(row)) {
      bucket.ownRequests += row.requests;
    } else {
      bucket.platformRequests += row.requests;
    }
    bucket.errors += row.errors;
  }
  return [...byTimestamp.values()].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp)
  );
}

/** How the run details name the endpoint that served a step. */
export function rpcStepEndpointLabel(step: {
  rpcOrigin: RpcOrigin | null;
  rpcConfigName: string | null;
}): string | null {
  return step.rpcOrigin === null
    ? null
    : endpointName(step.rpcOrigin, step.rpcConfigName);
}

function endpointName(origin: RpcOrigin, configName: string | null): string {
  return origin === RpcOrigin.ORG
    ? `Your endpoint: ${configName ?? REMOVED_CONFIG_LABEL.toLowerCase()}`
    : KEEPERHUB_ENDPOINT_LABEL;
}

/** Every config a set of steps names, for one name lookup. */
export function rpcStepConfigIds(
  steps: Array<{
    rpcConfigId: string | null;
    rpcEndpoints: RpcEndpointUsage[] | null;
  }>
): string[] {
  const ids = new Set<string>();
  for (const step of steps) {
    if (step.rpcConfigId) {
      ids.add(step.rpcConfigId);
    }
    for (const usage of step.rpcEndpoints ?? []) {
      if (usage.configId) {
        ids.add(usage.configId);
      }
    }
  }
  return [...ids];
}

/** A step's endpoints with their names, the busiest first. */
export function namedRpcEndpoints(
  usage: RpcEndpointUsage[] | null,
  names: ReadonlyMap<string, string>
): RpcEndpointUsageView[] {
  return (usage ?? [])
    .map((entry) => ({
      ...entry,
      configName: entry.configId ? (names.get(entry.configId) ?? null) : null,
    }))
    .sort((a, b) => b.requests - a.requests);
}

/** How the run details name one endpoint a step used. */
export function rpcEndpointUsageLabel(usage: {
  origin: RpcOrigin;
  configName: string | null;
  position: RpcRoutePosition;
}): string {
  const name = endpointName(usage.origin, usage.configName);
  return usage.position === RpcRoutePosition.FALLBACK
    ? `${name} (fallback)`
    : name;
}

/** What a step's details show about the endpoints that served it. */
export type RpcStepDetail =
  | { kind: "none" }
  | { kind: "single"; endpoint: RpcEndpointUsageView }
  | { kind: "list"; endpoints: RpcEndpointUsageView[] };

/**
 * One endpoint that served every call is named on its own; the breakdown is
 * shown only when it says more, because several endpoints served the step
 * or a call failed or reverted. Steps recorded before the breakdown was kept
 * fall back to the endpoint the step was attributed to.
 */
export function rpcStepDetail(step: {
  rpcOrigin: RpcOrigin | null;
  rpcConfigId: string | null;
  rpcConfigName: string | null;
  /** Absent from an older server's answer, which only had the attribution. */
  rpcEndpoints?: RpcEndpointUsageView[];
}): RpcStepDetail {
  const endpoints = step.rpcEndpoints ?? [];
  const [only, ...others] = endpoints;
  if (
    only &&
    others.length === 0 &&
    only.errors === 0 &&
    (only.reverts ?? 0) === 0
  ) {
    return { kind: "single", endpoint: only };
  }
  if (only) {
    return { kind: "list", endpoints };
  }
  if (step.rpcOrigin === null) {
    return { kind: "none" };
  }
  return {
    kind: "single",
    endpoint: {
      origin: step.rpcOrigin,
      configId: step.rpcConfigId,
      configName: step.rpcConfigName,
      position: RpcRoutePosition.PRIMARY,
      requests: 0,
      errors: 0,
    },
  };
}

/** Share of `part` in `total` as a 0..1 fraction, null when total is zero. */
export function shareOf(part: number, total: number): number | null {
  return total > 0 ? part / total : null;
}

const SHARE_STEP = 0.001;

/**
 * A share as a percentage with one decimal. Rounding never reaches an end
 * the data does not: a share above zero never reads 0%, and one below all
 * never reads 100%.
 */
export function formatSharePercent(share: number | null): string {
  if (share === null) {
    return "-";
  }
  if (share <= 0) {
    return "0%";
  }
  if (share >= 1) {
    return "100%";
  }
  if (share < SHARE_STEP) {
    return "<0.1%";
  }
  if (share > 1 - SHARE_STEP) {
    return ">99.9%";
  }
  return `${(share * 100).toFixed(1)}%`;
}

const MAX_EXACT_DECIMALS = 8;

/**
 * A share as a percentage with the fewest decimals, from two, that keep it
 * off 0% and 100% when it is neither: the figure a rounded one stands for.
 */
export function formatSharePercentExact(share: number): string {
  if (share <= 0) {
    return "0%";
  }
  if (share >= 1) {
    return "100%";
  }
  const percent = share * 100;
  for (let decimals = 2; decimals < MAX_EXACT_DECIMALS; decimals += 1) {
    const text = percent.toFixed(decimals);
    const shown = Number(text);
    if (shown > 0 && shown < 100) {
      return `${text}%`;
    }
  }
  return `${percent.toFixed(MAX_EXACT_DECIMALS)}%`;
}

/**
 * For each chain set to own RPC only, how many requests KeeperHub endpoints
 * served on it in the range. Anything above zero is worth investigating.
 */
export function ownRpcOnlyChainUsage(
  rows: readonly RpcUsageRow[],
  chains: ReadonlyMap<number, string | null>
): RpcOwnOnlyChainUsage[] {
  const platformByChain = new Map<number, number>();
  for (const row of rows) {
    if (!isOwnEndpoint(row)) {
      platformByChain.set(
        row.chainId,
        (platformByChain.get(row.chainId) ?? 0) + row.requests
      );
    }
  }
  return [...chains.entries()]
    .sort(([a], [b]) => a - b)
    .map(([chainId, chainName]) => ({
      chainId,
      chainName,
      platformRequests: platformByChain.get(chainId) ?? 0,
    }));
}
