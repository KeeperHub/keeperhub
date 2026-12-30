"use client";

import { useAtomValue, useSetAtom, useStore } from "jotai";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { toast } from "sonner";
import { COUNTS_FAILED } from "@/lib/analytics/error-text";
import { type LivePoll, startLivePoll } from "@/lib/analytics/live-poll";
import { loadJson } from "@/lib/analytics/load-json";
import {
  type AnalyticsPart,
  analyticsKeys,
  notUpdatedText,
} from "@/lib/analytics/parts";
import {
  readFacets,
  readRpcUsage,
  readRuns,
  readSummary,
  readTimeSeries,
} from "@/lib/analytics/read-answers";
import { buildRunsQuery } from "@/lib/analytics/runs-query";
import type { RunFacets, RunsResponse } from "@/lib/analytics/types";
import {
  analyticsCards,
  analyticsExecutions,
  analyticsFacetStateAtom,
  analyticsFacetsAtom,
  analyticsGateAtom,
  analyticsKeysAtom,
  analyticsOpenedStepsAtom,
  analyticsOrganizationIdAtom,
  analyticsPageLoadingAtom,
  analyticsRpc,
  analyticsRuns,
  analyticsRunsAtom,
  analyticsRunsErrorAtom,
  analyticsRunsFiltersAtom,
  analyticsWaitAtom,
  type PartAtoms,
  type PartPatch,
  type WaitStage,
} from "@/lib/atoms/analytics";
import { authClient } from "@/lib/auth-client";
import { fetchSteps, isUnfinished } from "./use-run-steps";
import { viewerTimeZone } from "./viewer-time-zone";

/** After these waits the page says that it is loading, and then why it takes long. */
const WAIT_STAGES: [ms: number, stage: WaitStage][] = [
  [1000, 1],
  [5000, 2],
];
/** From here on, a shorter period may help a request that failed. */
const SLOW_MS = 5000;

const UPDATE_TOAST_ID = "analytics-not-updated";

function buildQuery(params: Record<string, string | null | undefined>): string {
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      entries.push([key, value]);
    }
  }
  return new URLSearchParams(entries).toString();
}

/** A request on its way. A second one for the same answer waits for it too. */
type Flight = {
  id: string;
  controller: AbortController;
  done: Promise<Outcome>;
};

/** `kept`: it failed, but the part still shows its earlier data. */
type Outcome = "ok" | "failed" | "kept";

type FlightName = AnalyticsPart | "statusCounts" | "rows";

type LoadOptions = {
  page?: number;
  /** False for an automatic update, which shows nothing while it runs. */
  byReader: boolean;
};

type PartRequest<T> = {
  name: AnalyticsPart;
  url: string;
  key: string;
  atoms: PartAtoms<T>;
  read: (body: unknown) => T | null;
  /** Whether an answer still fits what is shown. */
  isWanted?: () => boolean;
  onLoaded?: () => void;
  /** With the server's own words, if any. True when the old data has to go. */
  onFailed?: (message: string | null) => boolean;
};

/** @param shownParts the parts on the screen: only these raise a message */
export function useAnalytics(shownParts: readonly AnalyticsPart[]): {
  refetch: () => Promise<void>;
} {
  const {
    data: activeOrg,
    isPending: isOrgPending,
    error: orgError,
  } = authClient.useActiveOrganization();
  const activeOrgId = activeOrg?.id ?? null;
  const hasNoOrganization = !(activeOrgId || isOrgPending || orgError);
  const filters = useAtomValue(analyticsRunsFiltersAtom);
  const { range, projectId, customStart, customEnd } = filters;
  const isPageLoading = useAtomValue(analyticsPageLoadingAtom);
  const gate = useAtomValue(analyticsGateAtom);
  const setOrganizationId = useSetAtom(analyticsOrganizationIdAtom);
  const store = useStore();

  const eventSourceRef = useRef<EventSource | null>(null);
  const streamFailedRef = useRef(false);
  const pollRef = useRef<LivePoll | null>(null);
  const flightsRef = useRef(new Map<FlightName, Flight>());
  const loadCountRef = useRef(0);
  // Something changed on the server while a load was running.
  const isStaleRef = useRef(false);
  const waitRef = useRef<{ period: string; loads: number; stop: () => void }>({
    period: "",
    loads: 0,
    stop: () => undefined,
  });
  // Parts whose failed update the reader was told about.
  const toldRef = useRef(new Set<AnalyticsPart>());
  const updateIfStaleRef = useRef<() => void>(() => undefined);
  const shownPartsRef = useRef(shownParts);
  useEffect(() => {
    shownPartsRef.current = shownParts;
  });

  // Before the browser paints, so no number is seen under another organization.
  useLayoutEffect(
    () => setOrganizationId(activeOrgId),
    [activeOrgId, setOrganizationId]
  );

  const abortAll = useCallback((): void => {
    for (const flight of flightsRef.current.values()) {
      flight.controller.abort();
    }
    flightsRef.current.clear();
  }, []);

  const cleanupSSE = useCallback((): void => {
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
  }, []);

  useEffect(() => {
    if (hasNoOrganization) {
      store.set(analyticsGateAtom, "ORG_REQUIRED");
    }
  }, [hasNoOrganization, store]);

  // Signed out or without an organization: nothing is asked until a load the
  // reader starts succeeds. The stream ends too, and the timer takes over then.
  useEffect(() => {
    if (gate) {
      streamFailedRef.current = true;
      isStaleRef.current = false;
      abortAll();
      cleanupSSE();
    }
  }, [gate, abortAll, cleanupSSE]);

  /** Joins the request for the same answer, or replaces the one for another. */
  const fly = useCallback(
    (
      name: FlightName,
      id: string,
      run: (signal: AbortSignal, isCurrent: () => boolean) => Promise<Outcome>
    ): Promise<Outcome> => {
      const flights = flightsRef.current;
      const running = flights.get(name);
      if (running?.id === id) {
        return running.done;
      }
      running?.controller.abort();
      const controller = new AbortController();
      const isCurrent = (): boolean =>
        flights.get(name)?.controller === controller;
      const done = run(controller.signal, isCurrent).finally(() => {
        if (isCurrent()) {
          flights.delete(name);
        }
      });
      flights.set(name, { id, controller, done });
      return done;
    },
    []
  );

  const loadPart = useCallback(
    <T>(request: PartRequest<T>, byReader: boolean): Promise<Outcome> => {
      const { name, url, key, atoms, read } = request;
      const update = (patch: PartPatch<T>): void =>
        store.set(atoms.update, key, patch);
      if (byReader) {
        update({ pending: true });
      }
      return fly(name, `${key} ${url}`, async (signal, isCurrent) => {
        const sentAt = Date.now();
        const result = await loadJson(url, read, {
          signal,
          organizationId: activeOrgId,
        });
        if (result.status === "aborted" || !isCurrent()) {
          return "ok";
        }
        if (result.status === "gate") {
          store.set(analyticsGateAtom, result.gate);
          return "ok";
        }
        if (result.status === "loaded") {
          store.set(analyticsGateAtom, null);
          toldRef.current.delete(name);
          update({ pending: false, failure: null });
          if (request.isWanted?.() !== false) {
            update({ data: result.data, filters, loadedAt: Date.now() });
            request.onLoaded?.();
          }
          return "ok";
        }
        if (request.isWanted?.() === false) {
          update({ pending: false });
          return "ok";
        }
        const slow = Date.now() - sentAt >= SLOW_MS;
        update({
          pending: false,
          failure: { kind: result.kind, slow },
          ...(request.onFailed?.(result.message) ? { data: null } : {}),
        });
        return store.get(atoms.view).data === null ? "failed" : "kept";
      });
    },
    [store, filters, activeOrgId, fly]
  );

  const loadStatusCounts = useCallback(
    (key: string): Promise<Outcome> => {
      // The status counts sit under every filter except status itself, so the
      // facets request carries the same query with that one dimension lifted.
      // Status only. The network and gas counts read the step logs, and this
      // request repeats every poll for every open dashboard, so they are fetched
      // when their dropdown opens instead.
      const query = buildRunsQuery({
        ...filters,
        omitStatus: true,
        dimensions: ["status"],
      });
      const url = `/api/analytics/facets?${query}`;
      return fly("statusCounts", `${key} ${url}`, async (signal, isCurrent) => {
        const result = await loadJson(url, readFacets, {
          signal,
          organizationId: activeOrgId,
        });
        const isShown = store.get(analyticsKeysAtom).facets.status === key;
        if (result.status === "aborted" || !(isCurrent() && isShown)) {
          return "ok";
        }
        if (result.status === "gate") {
          store.set(analyticsGateAtom, result.gate);
          return "ok";
        }
        // Take the status counts alone. The response still carries the other
        // keys, empty, because they were not computed - spreading the whole
        // object would blank whichever step-log counts a dropdown had already
        // loaded, on every poll tick.
        const isLoaded = result.status === "loaded";
        const statusCounts: RunFacets["statusCounts"] = isLoaded
          ? result.data.statusCounts
          : {};
        store.set(analyticsFacetsAtom, (current) => ({
          ...current,
          statusCounts,
        }));
        store.set(analyticsFacetStateAtom, {
          status: {
            loaded: isLoaded,
            error: isLoaded ? null : (result.message ?? COUNTS_FAILED),
          },
        });
        return isLoaded ? "ok" : "failed";
      });
    },
    [store, filters, activeOrgId, fly]
  );

  /** Times how long the reader waits; a second load for the same period joins. */
  const startWait = useCallback(
    (period: string): (() => void) => {
      let wait = waitRef.current;
      if (wait.period !== period || wait.loads === 0) {
        wait.stop();
        store.set(analyticsWaitAtom, { period, stage: 0 });
        const timers = WAIT_STAGES.map(([ms, stage]) =>
          setTimeout(() => store.set(analyticsWaitAtom, { period, stage }), ms)
        );
        wait = {
          period,
          loads: 0,
          stop: () => {
            for (const timer of timers) {
              clearTimeout(timer);
            }
          },
        };
        waitRef.current = wait;
      }
      wait.loads += 1;
      return (): void => {
        wait.loads -= 1;
        if (wait.loads === 0) {
          wait.stop();
        }
      };
    },
    [store]
  );

  // Loads everything; false when a part of it could not be read.
  const loadAll = useCallback(
    async ({ page = 1, byReader }: LoadOptions): Promise<boolean> => {
      if (!activeOrgId) {
        return true;
      }
      const keys = analyticsKeys(activeOrgId, filters);
      const period = {
        range,
        customStart,
        customEnd,
        // The server truncates the chart buckets in this zone, so a day on the
        // axis is the viewer's day rather than the server's.
        tz: viewerTimeZone(),
      };
      const baseQuery = buildQuery({ ...period, projectId });
      const shownPage = store.get(analyticsRunsAtom)?.page;
      const showsError = store.get(analyticsRunsErrorAtom) !== null;
      const showsTheseFilters =
        !showsError && store.get(analyticsRuns.view).filters === filters;
      flightsRef.current.get("rows")?.controller.abort();

      loadCountRef.current += 1;
      const endWait = byReader ? startWait(keys.period) : null;
      const names = ["cards", "executions", "rpc", "runs"] as const;
      try {
        const [counts, ...outcomes] = await Promise.all([
          loadStatusCounts(keys.facets.status),
          loadPart(
            {
              name: "cards",
              url: `/api/analytics/summary?${baseQuery}`,
              key: keys.period,
              atoms: analyticsCards,
              read: readSummary,
            },
            byReader
          ),
          loadPart(
            {
              name: "executions",
              url: `/api/analytics/time-series?${baseQuery}`,
              key: keys.period,
              atoms: analyticsExecutions,
              read: readTimeSeries,
            },
            byReader
          ),
          loadPart(
            {
              name: "rpc",
              url: `/api/analytics/rpc-usage?${buildQuery(period)}`,
              key: keys.rpcPeriod,
              atoms: analyticsRpc,
              read: readRpcUsage,
            },
            byReader
          ),
          loadPart<RunsResponse>(
            {
              name: "runs",
              url: `/api/analytics/runs?${buildRunsQuery({ ...filters, page })}`,
              key: keys.period,
              atoms: analyticsRuns,
              read: (body) => readRuns(body),
              // The reader may have turned the page meanwhile.
              isWanted: () => store.get(analyticsRunsAtom)?.page === shownPage,
              onLoaded: () => store.set(analyticsRunsErrorAtom, null),
              onFailed: (message) => {
                if (showsTheseFilters || (message === null && !showsError)) {
                  return false;
                }
                // The old list's page and total are not this request's.
                store.set(
                  analyticsRunsErrorAtom,
                  message === null ? null : { message, page }
                );
                return true;
              },
            },
            byReader
          ),
        ]);
        const kept = names.filter(
          (name, index) =>
            outcomes[index] === "kept" &&
            shownPartsRef.current.includes(name) &&
            (byReader || !toldRef.current.has(name))
        );
        if (kept.length > 0) {
          for (const name of kept) {
            toldRef.current.add(name);
          }
          toast.error(notUpdatedText(kept), { id: UPDATE_TOAST_ID });
        }
        return [counts, ...outcomes].every((outcome) => outcome === "ok");
      } finally {
        endWait?.();
        loadCountRef.current -= 1;
        updateIfStaleRef.current();
      }
    },
    [
      activeOrgId,
      filters,
      range,
      projectId,
      customStart,
      customEnd,
      store,
      startWait,
      loadPart,
      loadStatusCounts,
    ]
  );

  // The timer waits for every load, also one the reader asked for.
  const load = useCallback(
    async (options: LoadOptions): Promise<void> =>
      pollRef.current
        ? pollRef.current.track(() => loadAll(options))
        : loadAll(options).then(() => undefined),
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
    const url = `/api/analytics/runs?${query}`;
    const outcome = await fly("rows", url, async (signal) => {
      const result = await loadJson(
        url,
        (body) => readRuns(body, shown.total),
        { signal, organizationId: store.get(analyticsOrganizationIdAtom) }
      );
      if (result.status === "gate") {
        store.set(analyticsGateAtom, result.gate);
      }
      if (result.status === "gate" || result.status === "failed") {
        return "failed";
      }
      // Another page or filter was chosen meanwhile: this answer is not its.
      if (
        result.status === "loaded" &&
        store.get(analyticsRunsAtom) === shown
      ) {
        store.set(analyticsRunsAtom, result.data);
        await reloadOpenedSteps();
      }
      return "ok";
    });
    return outcome === "ok";
  }, [store, fly, reloadOpenedSteps]);

  // Loads everything again without a sign of it, on the page that is shown.
  // After an error there may be no list, only the page that was asked for.
  const updateAll = async (): Promise<boolean> => {
    const page =
      store.get(analyticsRunsErrorAtom)?.page ??
      store.get(analyticsRunsAtom)?.page;
    const isLoaded = await loadAll({ page, byReader: false });
    if (isLoaded) {
      await reloadOpenedSteps();
    }
    return isLoaded;
  };

  // What the timer asks: everything without the stream, else unfinished rows.
  const nextRequest = (): (() => Promise<boolean>) | null => {
    if (store.get(analyticsGateAtom) || store.get(analyticsPageLoadingAtom)) {
      return null;
    }
    if (streamFailedRef.current) {
      return updateAll;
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

  // A change on the server never stops a load that is running: it only marks
  // its answers as old, and one more load follows when it has ended.
  const updateIfStale = (): void => {
    const isBusy =
      loadCountRef.current > 0 ||
      store.get(analyticsPageLoadingAtom) ||
      store.get(analyticsGateAtom) !== null;
    if (isStaleRef.current && !isBusy) {
      isStaleRef.current = false;
      pollRef.current?.track(updateAll).catch(() => {
        /* counted as an error in track */
      });
    }
  };
  useEffect(() => {
    nextRequestRef.current = nextRequest;
    updateIfStaleRef.current = updateIfStale;
  });

  // Before the first load, so that the timer knows about it.
  useEffect(() => {
    const poll = startLivePoll(() => nextRequestRef.current());
    pollRef.current = poll;
    return (): void => {
      poll.stop();
      pollRef.current = null;
      waitRef.current.stop();
      waitRef.current = { period: "", loads: 0, stop: () => undefined };
      abortAll();
    };
  }, [abortAll]);

  const startSSE = useCallback((): void => {
    cleanupSSE();
    streamFailedRef.current = false;

    const { period } = analyticsKeys(activeOrgId, filters);
    const query = buildQuery({ range, projectId, customStart, customEnd });
    const source = new EventSource(`/api/analytics/stream?${query}`);

    source.onmessage = (event: MessageEvent): void => {
      try {
        const parsed = JSON.parse(event.data as string) as {
          type: string;
          data: unknown;
        };

        if (parsed.type === "summary") {
          const data = readSummary(parsed.data);
          if (data) {
            store.set(analyticsCards.update, period, {
              data,
              loadedAt: Date.now(),
              failure: null,
              pending: false,
            });
          }
        } else if (parsed.type === "new-run" || parsed.type === "run-updated") {
          isStaleRef.current = true;
          updateIfStaleRef.current();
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
    activeOrgId,
    filters,
    range,
    projectId,
    customStart,
    customEnd,
    cleanupSSE,
    store,
  ]);

  // On mount, and when the range, a filter or the organization changes
  useEffect(() => {
    load({ byReader: true }).catch(() => {
      /* failures are kept with each part */
    });
  }, [load]);

  // A page the reader turned to holds an update back until it is there.
  useEffect(() => {
    if (!isPageLoading) {
      updateIfStaleRef.current();
    }
  }, [isPageLoading]);

  // SSE for real-time updates; without it the timer reloads everything
  useEffect(() => {
    startSSE();

    return cleanupSSE;
  }, [startSSE, cleanupSSE]);

  const refetch = useCallback(
    (): Promise<void> => load({ byReader: true }),
    [load]
  );
  return { refetch };
}
