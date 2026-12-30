"use client";

import { useAtomValue } from "jotai";
import type { FacetDimension } from "@/lib/analytics/types";
import { analyticsFacetStateAtom } from "@/lib/atoms/analytics";

/** Whether one filter's counts are there, and why not. */
export function useFacetState(dimension: FacetDimension): {
  isCounted: boolean;
  error: string | null;
  /** A count to show: none, and not 0, while the counts are missing. */
  countOf: (count: number | undefined) => number | undefined;
} {
  const state = useAtomValue(analyticsFacetStateAtom)[dimension];
  const isCounted = state?.loaded === true;
  return {
    isCounted,
    error: state?.error ?? null,
    countOf: (count) => (isCounted ? (count ?? 0) : undefined),
  };
}
