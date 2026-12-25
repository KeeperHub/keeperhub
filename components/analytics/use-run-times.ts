"use client";

import { useAtomValue } from "jotai";
import { useCallback, useEffect, useState } from "react";
import { tooLongMessage } from "@/lib/analytics/error-text";
import type { RunTimesMetric, RunTimesResponse } from "@/lib/analytics/types";
import {
  analyticsRefreshCountAtom,
  analyticsRunsFiltersAtom,
} from "@/lib/atoms/analytics";
import { authClient } from "@/lib/auth-client";
import { viewerTimeZone } from "./viewer-time-zone";

const LOAD_FAILED = "These times could not be loaded.";

type Loaded = {
  /** What it was asked for; an answer for anything else is not shown. */
  key: string;
  data: RunTimesResponse | null;
  error: string | null;
};

export type RunTimesState = {
  data: RunTimesResponse | null;
  error: string | null;
  loading: boolean;
  retry: () => void;
};

/** One graph's times: asked while it is shown, on a new range or project, and on Refresh. */
export function useRunTimes(metric: RunTimesMetric): RunTimesState {
  const { range, projectId, customStart, customEnd } = useAtomValue(
    analyticsRunsFiltersAtom
  );
  const refreshCount = useAtomValue(analyticsRefreshCountAtom);
  const { data: organization } = authClient.useActiveOrganization();
  const [retryCount, setRetryCount] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loading, setLoading] = useState(true);

  const params = new URLSearchParams({ metric, range, tz: viewerTimeZone() });
  for (const [name, value] of Object.entries({
    projectId,
    customStart,
    customEnd,
  })) {
    if (value) {
      params.set(name, value);
    }
  }
  const query = params.toString();
  const key = `${organization?.id ?? ""}?${query}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the counts only ask again
  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<Loaded> => {
      const response = await fetch(`/api/analytics/run-times?${query}`, {
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = (await tooLongMessage(response)) ?? LOAD_FAILED;
        return { key, data: null, error };
      }
      return {
        key,
        data: (await response.json()) as RunTimesResponse,
        error: null,
      };
    };
    setLoading(true);
    load()
      .catch(() => ({ key, data: null, error: LOAD_FAILED }))
      .then((next) => {
        if (!controller.signal.aborted) {
          setLoaded(next);
          setLoading(false);
        }
      });
    return (): void => controller.abort();
  }, [key, query, refreshCount, retryCount]);

  const retry = useCallback(
    (): void => setRetryCount((count) => count + 1),
    []
  );
  const current = loaded?.key === key ? loaded : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: loading || current === null,
    retry,
  };
}
