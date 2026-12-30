import { type Atom, atom, type PrimitiveAtom, type WritableAtom } from "jotai";
import {
  type AnalyticsKeys,
  analyticsKeys,
  type PartFailure,
} from "@/lib/analytics/parts";
import type {
  ExecutionPresetId,
  StartupPresetId,
} from "@/lib/analytics/duration-presets";
import type { LatencyFilter, RunsQueryInput } from "@/lib/analytics/runs-query";
import type {
  AnalyticsSummary,
  FacetDimension,
  GasSpend,
  NormalizedStatus,
  RunSource,
  RunsResponse,
  RunFacets,
  RpcUsageResponse,
  StepLog,
  TimeRange,
  TimeSeriesResponse,
} from "@/lib/analytics/types";

export const analyticsRangeAtom = atom<TimeRange>("24h");

export const analyticsCustomStartAtom = atom<string | null>(null);
export const analyticsCustomEndAtom = atom<string | null>(null);

/** The screen to show instead of the numbers, when the server names one. */
export const analyticsGateAtom = atom<"AUTH_REQUIRED" | "ORG_REQUIRED" | null>(
  null
);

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

/** True while the reader waits for another page. */
export const analyticsPageLoadingAtom = atom(false);

/** An opened row's steps, null when they could not be read. `final`: the run had ended by then. */
export type OpenedRunSteps = { steps: StepLog[] | null; final: boolean };
export const analyticsOpenedStepsAtom = atom<Record<string, OpenedRunSteps>>(
  {}
);

/** Counts the presses of Refresh, which also reloads the run times graphs. */
export const analyticsRefreshCountAtom = atom(0);

export const analyticsOrganizationIdAtom = atom<string | null>(null);

/** What an answer has to be for, to be shown now. */
export const analyticsKeysAtom = atom<AnalyticsKeys>((get) =>
  analyticsKeys(get(analyticsOrganizationIdAtom), get(analyticsRunsFiltersAtom))
);

type PartRecord<T> = {
  /** What it was asked for; an answer for anything else is not shown. */
  key: string;
  data: T | null;
  loadedAt: number | null;
  /** Why the last request failed; the data of an earlier one may still stand. */
  failure: PartFailure | null;
  /** Whether the reader waits for an answer; an automatic update does not count. */
  pending: boolean;
  /** The filters the data was asked with. */
  filters: RunsQueryInput | null;
};

export type PartView<T> = Omit<PartRecord<T>, "key"> & {
  state: "loading" | "loaded" | "failed";
};

export type PartPatch<T> = Partial<Omit<PartRecord<T>, "key">>;

export type PartAtoms<T> = {
  view: Atom<PartView<T>>;
  data: WritableAtom<T | null, [T | null], void>;
  /** Changes nothing when `key` is no longer the one shown. */
  update: WritableAtom<null, [key: string, patch: PartPatch<T>], void>;
};

const NOTHING_YET = {
  data: null,
  loadedAt: null,
  failure: null,
  pending: false,
  filters: null,
};

/** One part of the page: its answer together with what it was asked for. */
function partAtoms<T>(name: "period" | "rpcPeriod"): PartAtoms<T> {
  const stored: PrimitiveAtom<PartRecord<T> | null> =
    atom<PartRecord<T> | null>(null);
  const current = atom<PartRecord<T>>((get) => {
    const key = get(analyticsKeysAtom)[name];
    const record = get(stored);
    return record?.key === key ? record : { ...NOTHING_YET, key };
  });
  const update = atom(
    null,
    (get, set, key: string, patch: PartPatch<T>): void => {
      const record = get(current);
      if (record.key === key) {
        set(stored, { ...record, ...patch });
      }
    }
  );
  return {
    update,
    view: atom((get): PartView<T> => {
      const { key: _key, ...record } = get(current);
      if (record.data !== null) {
        return { ...record, state: "loaded" };
      }
      const hasFailed = record.failure !== null && !record.pending;
      return { ...record, state: hasFailed ? "failed" : "loading" };
    }),
    data: atom(
      (get) => get(current).data,
      (get, set, data: T | null): void => {
        const { key } = get(current);
        const filters = get(analyticsRunsFiltersAtom);
        const loadedAt = data === null ? null : Date.now();
        set(update, key, { ...NOTHING_YET, data, filters, loadedAt });
      }
    ),
  };
}

export const analyticsCards = partAtoms<AnalyticsSummary>("period");
export const analyticsExecutions = partAtoms<TimeSeriesResponse>("period");
/** RPC usage is not split by project, so a new project keeps it. */
export const analyticsRpc = partAtoms<RpcUsageResponse>("rpcPeriod");
export const analyticsRuns = partAtoms<RunsResponse>("period");

export const analyticsSummaryAtom = analyticsCards.data;
export const analyticsRpcUsageAtom = analyticsRpc.data;
export const analyticsRunsAtom = analyticsRuns.data;

type RunsError = { message: string; page: number };
type RunsErrorUpdate =
  | RunsError
  | null
  | ((current: RunsError | null) => RunsError | null);

const storedRunsErrorAtom = atom<{ key: string; error: RunsError } | null>(
  null
);
/** Set when the list could not be read in time; Retry asks for `page` again. */
export const analyticsRunsErrorAtom = atom(
  (get) => {
    const stored = get(storedRunsErrorAtom);
    return stored?.key === get(analyticsKeysAtom).period ? stored.error : null;
  },
  (get, set, next: RunsErrorUpdate): void => {
    const error =
      typeof next === "function" ? next(get(analyticsRunsErrorAtom)) : next;
    const { period } = get(analyticsKeysAtom);
    set(storedRunsErrorAtom, error ? { key: period, error } : null);
  }
);

/** The runs list's state, with a page that took too long as failed. */
export const analyticsRunsStateAtom = atom((get): PartView<unknown>["state"] => {
  const { state, pending } = get(analyticsRuns.view);
  if (get(analyticsRunsErrorAtom) === null) {
    return state;
  }
  return pending ? "loading" : "failed";
});

type FacetState = { loaded: boolean; error: string | null };
type FacetStates = Partial<Record<FacetDimension, FacetState>>;

const storedFacetStateAtom = atom<
  Partial<Record<FacetDimension, FacetState & { key: string }>>
>({});
/** Per filter: whether its counts are current, and the message when they failed. */
export const analyticsFacetStateAtom = atom(
  (get): FacetStates => {
    const { facets } = get(analyticsKeysAtom);
    return Object.fromEntries(
      Object.entries(get(storedFacetStateAtom)).filter(
        ([dimension, state]) => state.key === facets[dimension as FacetDimension]
      )
    );
  },
  (get, set, changed: FacetStates): void => {
    const { facets } = get(analyticsKeysAtom);
    const next = { ...get(storedFacetStateAtom) };
    for (const dimension of Object.keys(changed) as FacetDimension[]) {
      const state = changed[dimension];
      if (state) {
        next[dimension] = { ...state, key: facets[dimension] };
      }
    }
    set(storedFacetStateAtom, next);
  }
);

/** How long the reader has waited: 1 from a second on, 2 from five seconds on. */
export type WaitStage = 0 | 1 | 2;
export const analyticsWaitAtom = atom<{ period: string; stage: WaitStage }>({
  period: "",
  stage: 0,
});
export const analyticsWaitStageAtom = atom((get): WaitStage => {
  const wait = get(analyticsWaitAtom);
  return wait.period === get(analyticsKeysAtom).period ? wait.stage : 0;
});
