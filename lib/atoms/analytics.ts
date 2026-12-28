import { atom } from "jotai";
import type {
  ExecutionPresetId,
  StartupPresetId,
} from "@/lib/analytics/duration-presets";
import type { LatencyFilter, RunsQueryInput } from "@/lib/analytics/runs-query";
import type {
  AnalyticsSummary,
  FacetDimension,
  GasSpend,
  NetworkBreakdown,
  NormalizedStatus,
  RunSource,
  RunsResponse,
  RunFacets,
  RpcUsageResponse,
  StepLog,
  TimeRange,
  TimeSeriesBucket,
} from "@/lib/analytics/types";

export const analyticsRangeAtom = atom<TimeRange>("24h");

export const analyticsCustomStartAtom = atom<string | null>(null);
export const analyticsCustomEndAtom = atom<string | null>(null);

export const analyticsSummaryAtom = atom<AnalyticsSummary | null>(null);
export const analyticsTimeSeriesAtom = atom<TimeSeriesBucket[]>([]);
// Width of one chart bucket, chosen server-side from how wide the window is.
// The axis labels read from this rather than from the range name, which says
// nothing about granularity once the range is a hand-picked one.
export const analyticsTimeSeriesIntervalAtom = atom<number>(60 * 60 * 1000);
export const analyticsNetworksAtom = atom<NetworkBreakdown[]>([]);
export const analyticsRpcUsageAtom = atom<RpcUsageResponse | null>(null);
export const analyticsRunsAtom = atom<RunsResponse | null>(null);

export const analyticsLoadingAtom = atom<boolean>(true);
export const analyticsErrorAtom = atom<string | null>(null);

// Every run filter is a set: an empty array means the dimension is not
// narrowing anything, and several values inside one dimension are a union.
export const analyticsStatusFiltersAtom = atom<NormalizedStatus[]>([]);
export const analyticsSourceFiltersAtom = atom<RunSource[]>([]);
export const analyticsNetworkFiltersAtom = atom<string[]>([]);
export const analyticsRpcEndpointFiltersAtom = atom<string[]>([]);
export const analyticsGasFiltersAtom = atom<GasSpend[]>([]);

export const analyticsLatencyFiltersAtom = atom<LatencyFilter[]>([]);

// Overlapping lengths would be confusing, so each of these is one choice.
export const analyticsStartupFilterAtom = atom<StartupPresetId | null>(null);
export const analyticsExecutionFilterAtom = atom<ExecutionPresetId | null>(null);

// Run counts per status, for the counts beside each status option.
export const analyticsFacetsAtom = atom<RunFacets>({
  statusCounts: {},
  networkCounts: {},
  gasCounts: {},
  rpcEndpointCounts: {},
  rpcConfigNames: {},
  startTypeCounts: {},
  lowLatencyMissedCount: 0,
});

// Per filter: whether its counts are current, and the message when they failed.
export const analyticsFacetStateAtom = atom<
  Partial<Record<FacetDimension, { loaded: boolean; error: string | null }>>
>({});

export const analyticsSearchAtom = atom("");

export const analyticsProjectIdAtom = atom<string | null>(null);

/** Everything the runs list is narrowed by; one object until a filter changes. */
export const analyticsRunsFiltersAtom = atom(
  (get) =>
    ({
      range: get(analyticsRangeAtom),
      statuses: get(analyticsStatusFiltersAtom),
      sources: get(analyticsSourceFiltersAtom),
      networks: get(analyticsNetworkFiltersAtom),
      rpcEndpoints: get(analyticsRpcEndpointFiltersAtom),
      gas: get(analyticsGasFiltersAtom),
      latencies: get(analyticsLatencyFiltersAtom),
      startup: get(analyticsStartupFilterAtom),
      execution: get(analyticsExecutionFilterAtom),
      search: get(analyticsSearchAtom),
      projectId: get(analyticsProjectIdAtom),
      customStart: get(analyticsCustomStartAtom),
      customEnd: get(analyticsCustomEndAtom),
    }) satisfies RunsQueryInput
);

/** Whether the filter bar narrows the list; the range and project do not count. */
export const analyticsHasRunFiltersAtom = atom((get) => {
  const filters = get(analyticsRunsFiltersAtom);
  return (
    filters.statuses.length > 0 ||
    filters.sources.length > 0 ||
    filters.networks.length > 0 ||
    filters.rpcEndpoints.length > 0 ||
    filters.gas.length > 0 ||
    filters.latencies.length > 0 ||
    filters.startup !== null ||
    filters.execution !== null ||
    filters.search.trim().length > 0
  );
});

export const analyticsClearRunFiltersAtom = atom(null, (_get, set) => {
  set(analyticsStatusFiltersAtom, []);
  set(analyticsSourceFiltersAtom, []);
  set(analyticsNetworkFiltersAtom, []);
  set(analyticsRpcEndpointFiltersAtom, []);
  set(analyticsGasFiltersAtom, []);
  set(analyticsLatencyFiltersAtom, []);
  set(analyticsStartupFilterAtom, null);
  set(analyticsExecutionFilterAtom, null);
  set(analyticsSearchAtom, "");
});

/** Set when the list could not be read in time; Retry asks for `page` again. */
export const analyticsRunsErrorAtom = atom<{
  message: string;
  page: number;
} | null>(null);

/** True while the reader waits for another page. */
export const analyticsPageLoadingAtom = atom(false);

/** An opened row's steps, null when they could not be read. `final`: the run had ended by then. */
export type OpenedRunSteps = { steps: StepLog[] | null; final: boolean };
export const analyticsOpenedStepsAtom = atom<Record<string, OpenedRunSteps>>(
  {}
);

/** Counts the presses of Refresh, which also reloads the run times graphs. */
export const analyticsRefreshCountAtom = atom(0);

export const analyticsLastUpdatedAtom = atom<Date | null>(null);
