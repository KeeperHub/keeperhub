"use client";

import { useAtom, useAtomValue, useSetAtom, useStore } from "jotai";
import { useCallback, useEffect, useRef } from "react";
import { tooLongMessage } from "@/lib/analytics/error-text";
import { type LivePoll, startLivePoll } from "@/lib/analytics/live-poll";
import { buildRunsQuery } from "@/lib/analytics/runs-query";
import {
  normalizeRunsResponse,
  type WireRunsResponse,
} from "@/lib/analytics/runs-response";
import type {
  AnalyticsSummary,
  NetworkBreakdown,
  RpcUsageResponse,
  RunFacets,
  TimeSeriesResponse,
} from "@/lib/analytics/types";
import {
  analyticsErrorAtom,
  analyticsFacetStateAtom,
  analyticsFacetsAtom,
  analyticsLastUpdatedAtom,
  analyticsLoadingAtom,
  analyticsNetworksAtom,
  analyticsOpenedStepsAtom,
  analyticsPageLoadingAtom,
  analyticsRpcUsageAtom,
  analyticsRunsAtom,
  analyticsRunsErrorAtom,
  analyticsRunsFiltersAtom,
  analyticsSummaryAtom,
  analyticsTimeSeriesAtom,
  analyticsTimeSeriesIntervalAtom,
} from "@/lib/atoms/analytics";
import { authClient } from "@/lib/auth-client";
import { noteServerDate } from "@/lib/server-clock";
import { fetchSteps, isUnfinished } from "./use-run-steps";
import { viewerTimeZone } from "./viewer-time-zone";

type UseAnalyticsReturn = {
  loading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
};

function buildQuery(params: Record<string, string | undefined>): string {
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      entries.push([key, value]);
    }
  }
  return new URLSearchParams(entries).toString();
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Failed to fetch analytics";
}

type FetchContext = {
  aborted: boolean;
  /** Whether a part could not be read. */
  failed: boolean;
  onAbort: (message: string) => void;
  onError: (message: string) => void;
};

async function processSection<T>(
  promise: Promise<Response>,
  label: string,
  ctx: FetchContext,
  onSuccess: (data: T) => void,
  /** Shows the server's message where the reader asked, instead of a toast. */
  onTooLong?: (message: string) => void
): Promise<void> {
  // The request was started for this call.
  const sentAt = Date.now();
  if (ctx.aborted) {
    return;
  }
  const res = await promise;
  if (ctx.aborted) {
    return;
  }
  if (res.status === 401) {
    ctx.onAbort("AUTH_REQUIRED");
    return;
  }
  // resolveOrganizationId answers 400 "No active organization" when an
  // authenticated session has no membership yet, and 404 "Organization not
  // found" when the active org is deactivated or gone. Both mean the
  // dashboard should show the join-an-org state, not a raw fetch error. A 403
  // is not mapped here on purpose: for this session-bound hook it cannot mean
  // a missing org (session callers carry no scope, so requireScope never
  // denies them) - it would only reach a key caller, and labelling an
  // insufficient-scope denial as "no organization" would be wrong.
  if (res.status === 400 || res.status === 404) {
    const body = (await res.json().catch(() => null)) as {
      error?: string;
    } | null;
    if (
      body?.error === "No active organization" ||
      body?.error === "Organization not found"
    ) {
      ctx.onAbort("ORG_REQUIRED");
      return;
    }
  }
  const tooLong = onTooLong ? await tooLongMessage(res) : null;
  if (tooLong !== null) {
    ctx.failed = true;
    if (!ctx.aborted) {
      onTooLong?.(tooLong);
    }
    return;
  }
  if (!res.ok) {
    throw new Error(`${label} fetch failed: ${res.status}`);
  }
  noteServerDate(res.headers?.get("date") ?? null, sentAt);
  const data = (await res.json()) as T;
  if (!ctx.aborted) {
    onSuccess(data);
  }
}

export function useAnalytics(): UseAnalyticsReturn {
  const { data: activeOrg } = authClient.useActiveOrganization();
  const activeOrgId = activeOrg?.id ?? null;

  const filters = useAtomValue(analyticsRunsFiltersAtom);
  const { range, projectId, customStart, customEnd } = filters;
  const store = useStore();
  const [loading, setLoading] = useAtom(analyticsLoadingAtom);
  const [error, setError] = useAtom(analyticsErrorAtom);

  const setSummary = useSetAtom(analyticsSummaryAtom);
  const setTimeSeries = useSetAtom(analyticsTimeSeriesAtom);
  const setTimeSeriesInterval = useSetAtom(analyticsTimeSeriesIntervalAtom);
  const setNetworks = useSetAtom(analyticsNetworksAtom);
  const setRpcUsage = useSetAtom(analyticsRpcUsageAtom);
  const setRuns = useSetAtom(analyticsRunsAtom);
  const setRunsError = useSetAtom(analyticsRunsErrorAtom);
  const setFacets = useSetAtom(analyticsFacetsAtom);
  const setFacetState = useSetAtom(analyticsFacetStateAtom);
  const setLastUpdated = useSetAtom(analyticsLastUpdatedAtom);

  const eventSourceRef = useRef<EventSource | null>(null);
  const streamFailedRef = useRef(false);
  const signedOutRef = useRef(false);
  const pollRef = useRef<LivePoll | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Loads everything; false when a part of it could not be read.
  const loadAll = useCallback(
    async (page = 1): Promise<boolean> => {
      if (!activeOrgId) {
        return true;
      }

      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setLoading(true);
      setError(null);

      const baseQuery = buildQuery({
        range,
        projectId: projectId ?? undefined,
        customStart: customStart ?? undefined,
        customEnd: customEnd ?? undefined,
        // The server truncates the chart buckets in this zone, so a day on the
        // axis is the viewer's day rather than the server's.
        tz: viewerTimeZone(),
      });
      const runsQuery = buildRunsQuery({ ...filters, page });
      // The status counts sit under every filter except status itself, so the
      // facets request carries the same query with that one dimension lifted.
      // Status only. The network and gas counts read the step logs, and this
      // request repeats every poll for every open dashboard, so they are fetched
      // when their dropdown opens instead.
      const facetsQuery = buildRunsQuery({
        ...filters,
        omitStatus: true,
        dimensions: ["status"],
      });

      const { signal } = controller;

      // Fire all fetches in parallel
      const summaryPromise = fetch(`/api/analytics/summary?${baseQuery}`, {
        signal,
      });
      const timeSeriesPromise = fetch(
        `/api/analytics/time-series?${baseQuery}`,
        {
          signal,
        }
      );
      const networksPromise = fetch(`/api/analytics/networks?${baseQuery}`, {
        signal,
      });
      const rpcUsagePromise = fetch(`/api/analytics/rpc-usage?${baseQuery}`, {
        signal,
      });
      const runsPromise = fetch(`/api/analytics/runs?${runsQuery}`, { signal });
      const facetsPromise = fetch(`/api/analytics/facets?${facetsQuery}`, {
        signal,
      });

      let pendingCount = 6;
      signedOutRef.current = false;
      const ctx: FetchContext = {
        aborted: false,
        failed: false,
        onAbort: (message: string): void => {
          ctx.aborted = true;
          setError(message);
          setLoading(false);
          signedOutRef.current = true;
          eventSourceRef.current?.close();
          eventSourceRef.current = null;
        },
        onError: (message: string): void => {
          ctx.failed = true;
          if (!ctx.aborted) {
            setError(message);
          }
        },
      };

      const onSectionDone = (): void => {
        pendingCount -= 1;
        if (pendingCount === 0) {
          setLoading(false);
        }
      };

      const wrapSection = async (task: Promise<void>): Promise<void> => {
        try {
          await task;
        } catch (err: unknown) {
          if (signal.aborted) {
            return;
          }
          ctx.onError(toErrorMessage(err));
        } finally {
          if (!signal.aborted) {
            onSectionDone();
          }
        }
      };

      // Process each fetch independently so atoms update as data arrives
      await Promise.all([
        wrapSection(
          processSection<AnalyticsSummary>(
            summaryPromise,
            "Summary",
            ctx,
            (data) => {
              setSummary(data);
              setLastUpdated(new Date());
            }
          )
        ),
        wrapSection(
          processSection<TimeSeriesResponse>(
            timeSeriesPromise,
            "Time series",
            ctx,
            (data) => {
              setTimeSeries(data.buckets);
              setTimeSeriesInterval(data.intervalMs);
            }
          )
        ),
        wrapSection(
          processSection<{ networks: NetworkBreakdown[] }>(
            networksPromise,
            "Networks",
            ctx,
            (data) => {
              setNetworks(data.networks);
            }
          )
        ),
        wrapSection(
          processSection<RpcUsageResponse>(
            rpcUsagePromise,
            "RPC usage",
            ctx,
            (data) => {
              setRpcUsage(data);
            }
          )
        ),
        wrapSection(
          processSection<WireRunsResponse>(
            runsPromise,
            "Runs",
            ctx,
            (data) => {
              setRuns(normalizeRunsResponse(data));
              setRunsError(null);
            },
            (message) => {
              // The old list's page and total are not this request's.
              setRuns(null);
              setRunsError({ message, page });
            }
          )
        ),
        wrapSection(
          processSection<RunFacets>(
            facetsPromise,
            "Facets",
            ctx,
            (data) => {
              // Take the status counts alone. The response still carries the other
              // keys, empty, because they were not computed - spreading the whole
              // object would blank whichever step-log counts a dropdown had
              // already loaded, on every poll tick.
              setFacets((current) => ({
                ...current,
                statusCounts: data.statusCounts,
              }));
              setFacetState((current) => ({
                ...current,
                status: { loaded: true, error: null },
              }));
            },
            (message) => {
              setFacets((current) => ({ ...current, statusCounts: {} }));
              setFacetState((current) => ({
                ...current,
                status: { loaded: false, error: message },
              }));
            }
          )
        ),
      ]);
      return !ctx.failed;
    },
    [
      activeOrgId,
      filters,
      range,
      projectId,
      customStart,
      customEnd,
      setLoading,
      setError,
      setSummary,
      setTimeSeries,
      setTimeSeriesInterval,
      setNetworks,
      setRpcUsage,
      setRuns,
      setRunsError,
      setFacets,
      setFacetState,
      setLastUpdated,
    ]
  );

  // The timer waits for every load, also one the reader asked for.
  const fetchData = useCallback(
    async (): Promise<void> =>
      pollRef.current
        ? pollRef.current.track(loadAll)
        : loadAll().then(() => undefined),
    [loadAll]
  );

  // The steps of opened rows, until they were read after the run's end.
  // A run whose steps cannot be read slows down nothing else.
  const reloadOpenedSteps = useCallback(async (): Promise<void> => {
    const rows = new Map(
      (store.get(analyticsRunsAtom)?.runs ?? []).map((run) => [run.id, run])
    );
    for (const [id, opened] of Object.entries(
      store.get(analyticsOpenedStepsAtom)
    )) {
      const run = rows.get(id);
      if (opened.final || !run) {
        continue;
      }
      const steps = await fetchSteps(id);
      if (steps === null) {
        continue;
      }
      store.set(analyticsOpenedStepsAtom, (current) =>
        current[id]
          ? { ...current, [id]: { steps, final: !isUnfinished(run) } }
          : current
      );
    }
  }, [store]);

  // Only the rows of the shown page, without the total and the facets.
  const reloadRows = useCallback(async (): Promise<boolean> => {
    const shown = store.get(analyticsRunsAtom);
    if (!shown) {
      return true;
    }
    const query = buildRunsQuery({
      ...store.get(analyticsRunsFiltersAtom),
      page: shown.page,
      withoutTotal: true,
    });
    const signal = abortControllerRef.current?.signal;
    const sentAt = Date.now();
    try {
      const response = await fetch(`/api/analytics/runs?${query}`, { signal });
      if (!response.ok) {
        return false;
      }
      noteServerDate(response.headers?.get("date") ?? null, sentAt);
      const rows = (await response.json()) as WireRunsResponse;
      // Another page or filter was chosen meanwhile: this answer is not its.
      if (store.get(analyticsRunsAtom) !== shown || signal?.aborted) {
        return true;
      }
      store.set(analyticsRunsAtom, normalizeRunsResponse(rows, shown.total));
      await reloadOpenedSteps();
      return true;
    } catch {
      return signal?.aborted ?? false;
    }
  }, [store, reloadOpenedSteps]);

  // What the timer asks: everything without the stream, else unfinished rows.
  const nextRequest = (): (() => Promise<boolean>) | null => {
    if (signedOutRef.current || store.get(analyticsPageLoadingAtom)) {
      return null;
    }
    if (streamFailedRef.current) {
      // After an error there may be no list, only the page that was asked for.
      const page =
        store.get(analyticsRunsErrorAtom)?.page ??
        store.get(analyticsRunsAtom)?.page;
      return async () => {
        const isLoaded = await loadAll(page);
        if (isLoaded) {
          await reloadOpenedSteps();
        }
        return isLoaded;
      };
    }
    const hasUnfinished =
      store.get(analyticsRunsErrorAtom) === null &&
      (store.get(analyticsRunsAtom)?.runs.some(isUnfinished) ||
        Object.values(store.get(analyticsOpenedStepsAtom)).some(
          (opened) => !opened.final
        ));
    return hasUnfinished ? reloadRows : null;
  };
  const nextRequestRef = useRef(nextRequest);
  useEffect(() => {
    nextRequestRef.current = nextRequest;
  });

  // Before the first load, so that the timer knows about it.
  useEffect(() => {
    const poll = startLivePoll(() => nextRequestRef.current());
    pollRef.current = poll;
    return (): void => {
      poll.stop();
      pollRef.current = null;
    };
  }, []);

  const cleanupSSE = useCallback((): void => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  }, []);

  const startSSE = useCallback((): void => {
    cleanupSSE();
    streamFailedRef.current = false;

    const query = buildQuery({
      range,
      projectId: projectId ?? undefined,
      customStart: customStart ?? undefined,
      customEnd: customEnd ?? undefined,
    });
    const source = new EventSource(`/api/analytics/stream?${query}`);

    source.onmessage = (event: MessageEvent): void => {
      try {
        const parsed = JSON.parse(event.data as string) as {
          type: string;
          data: unknown;
        };

        if (parsed.type === "summary") {
          setSummary(parsed.data as AnalyticsSummary);
          setLastUpdated(new Date());
        } else if (parsed.type === "new-run" || parsed.type === "run-updated") {
          fetchData().catch(() => {
            /* SSE-triggered refresh errors handled in fetchData */
          });
        }
      } catch {
        // Ignore malformed SSE messages
      }
    };

    source.onerror = (): void => {
      cleanupSSE();
      streamFailedRef.current = true;
    };

    eventSourceRef.current = source;
  }, [
    range,
    projectId,
    customStart,
    customEnd,
    cleanupSSE,
    setSummary,
    setLastUpdated,
    fetchData,
  ]);

  // Fetch on mount and when range/filters change
  useEffect(() => {
    fetchData().catch(() => {
      /* initial fetch errors handled in fetchData */
    });

    return (): void => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, [fetchData]);

  // Re-fetch when org switches
  const prevOrgIdRef = useRef(activeOrgId);
  useEffect(() => {
    if (prevOrgIdRef.current === activeOrgId) {
      return;
    }
    prevOrgIdRef.current = activeOrgId;
    fetchData().catch(() => {
      /* org-switch refetch errors handled in fetchData */
    });
  }, [activeOrgId, fetchData]);

  // SSE for real-time updates; without it the timer reloads everything
  useEffect(() => {
    startSSE();

    return cleanupSSE;
  }, [startSSE, cleanupSSE]);

  return { loading, error, refetch: fetchData };
}
