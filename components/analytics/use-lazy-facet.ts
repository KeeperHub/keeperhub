"use client";

import { useAtomValue, useSetAtom, useStore } from "jotai";
import { useCallback, useRef } from "react";
import { COUNTS_FAILED } from "@/lib/analytics/error-text";
import { loadJson } from "@/lib/analytics/load-json";
import { readFacets } from "@/lib/analytics/read-answers";
import { buildRunsQuery } from "@/lib/analytics/runs-query";
import type { FacetDimension, RunFacets } from "@/lib/analytics/types";
import {
  analyticsFacetStateAtom,
  analyticsFacetsAtom,
  analyticsGateAtom,
  analyticsKeysAtom,
  analyticsOrganizationIdAtom,
  analyticsRunsFiltersAtom,
} from "@/lib/atoms/analytics";

const CLEARED_COUNTS: Record<FacetDimension, Partial<RunFacets>> = {
  status: { statusCounts: {} },
  network: { networkCounts: {} },
  gas: { gasCounts: {} },
  rpc: { rpcEndpointCounts: {}, rpcConfigNames: {} },
  startup: { startTypeCounts: {}, lowLatencyMissedCount: 0 },
};

/** The keys one dimension's answer fills; the rest come back empty. */
function ownCounts(
  dimension: FacetDimension,
  data: RunFacets
): Partial<RunFacets> {
  const keys = Object.keys(CLEARED_COUNTS[dimension]) as (keyof RunFacets)[];
  return Object.fromEntries(
    keys.map((key) => [key, data[key] ?? CLEARED_COUNTS[dimension][key]])
  );
}

/**
 * Loads one facet dimension on demand.
 *
 * Network and gas counts both read `workflow_execution_logs`, which is the
 * table that took prod down when the run filters walked it too eagerly. Putting
 * them on the dashboard's ten-second poll would pay that cost for every open
 * tab forever, so they are fetched when the dropdown that shows them opens, and
 * only when the window or the other filters have actually moved since.
 */
export function useLazyFacet(dimension: FacetDimension): () => void {
  const setFacets = useSetAtom(analyticsFacetsAtom);
  const setFacetState = useSetAtom(analyticsFacetStateAtom);
  const filters = useAtomValue(analyticsRunsFiltersAtom);
  const store = useStore();
  const lastKey = useRef<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);

  return useCallback((): void => {
    // The status filter is carried, unlike the status facet's own request:
    // only the dimension being counted is lifted, and the server lifts network
    // and gas itself. Lifting status here too would label a chain with a count
    // taken across every status, which the listing contradicts the moment the
    // reader ticks it.
    const query = buildRunsQuery({
      ...filters,
      omitStatus: dimension === "status",
      omitStartup: dimension === "startup",
      dimensions: [dimension],
    });
    // Opening the same dropdown twice over unchanged filters asks nothing. Its
    // own choice does not count, and a failure is always asked again.
    const key = store.get(analyticsKeysAtom).facets[dimension];
    const hasFailed = Boolean(
      store.get(analyticsFacetStateAtom)[dimension]?.error
    );
    if (lastKey.current === key && !hasFailed) {
      return;
    }
    lastKey.current = key;

    // One request at a time per dimension: reopening after the window moved
    // must not let the older response land last and win.
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const settle = (counts: Partial<RunFacets>, error: string | null): void => {
      setFacets((current) => ({ ...current, ...counts }));
      setFacetState({ [dimension]: { loaded: error === null, error } });
    };
    setFacetState({ [dimension]: { loaded: false, error: null } });

    const load = async (): Promise<void> => {
      const result = await loadJson(
        `/api/analytics/facets?${query}`,
        readFacets,
        {
          signal: controller.signal,
          organizationId: store.get(analyticsOrganizationIdAtom),
        }
      );
      // An abort is not a failure: the newer request owns `lastKey` now.
      if (result.status === "aborted") {
        return;
      }
      if (store.get(analyticsKeysAtom).facets[dimension] !== key) {
        lastKey.current = null;
        return;
      }
      if (result.status === "gate") {
        store.set(analyticsGateAtom, result.gate);
        return;
      }
      if (result.status === "loaded") {
        // Take this dimension's key alone. The response fills the dimensions it
        // was not asked to compute with {}, so merging the whole object would
        // blank the counts another dropdown, or the poll, had already loaded.
        settle(ownCounts(dimension, result.data), null);
        return;
      }
      // Counts left from an earlier filter set would read as this one's, so
      // the options go unlabelled instead; the filter still works.
      settle(CLEARED_COUNTS[dimension], result.message ?? COUNTS_FAILED);
    };
    load().catch(() => {
      /* loadJson never throws */
    });
  }, [dimension, filters, store, setFacets, setFacetState]);
}
