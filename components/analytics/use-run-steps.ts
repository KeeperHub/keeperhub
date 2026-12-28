"use client";

import { useAtomValue, useSetAtom } from "jotai";
import { useCallback, useEffect, useRef, useState } from "react";
import type { StepLog, UnifiedRun } from "@/lib/analytics/types";
import { analyticsOpenedStepsAtom } from "@/lib/atoms/analytics";

/** Whether the list still has something new to say about this run. */
export function isUnfinished(run: UnifiedRun): boolean {
  return (
    run.startState === "waiting" ||
    run.status === "pending" ||
    run.status === "running"
  );
}

/** Null when the steps could not be read. */
export async function fetchSteps(runId: string): Promise<StepLog[] | null> {
  const response = await fetch(`/api/analytics/runs/${runId}/steps`);
  return response.ok ? ((await response.json()) as StepLog[]) : null;
}

type RunSteps = {
  isOpen: boolean;
  /** Null when they could not be read. */
  steps: StepLog[] | null;
  loading: boolean;
  toggle: () => void;
};

/** An opened row's steps. They are kept in an atom, so the page's timer renews them. */
export function useRunSteps(run: UnifiedRun): RunSteps {
  const opened = useAtomValue(analyticsOpenedStepsAtom)[run.id];
  const setOpened = useSetAtom(analyticsOpenedStepsAtom);
  const [isOpen, setIsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  // Only the last opening may store its answer; closing ends it.
  const opening = useRef(0);
  const { id, source } = run;
  const final = !isUnfinished(run);

  const forget = useCallback((): void => {
    opening.current += 1;
    setOpened(({ [id]: _closed, ...others }) => others);
  }, [id, setOpened]);

  // A row that leaves the list has no steps to renew.
  useEffect(() => forget, [forget]);

  const toggle = (): void => {
    if (isOpen) {
      setIsOpen(false);
      forget();
      return;
    }
    setIsOpen(true);
    if (source === "direct") {
      return;
    }
    setLoading(true);
    const own = opening.current;
    fetchSteps(id)
      .catch(() => null)
      .then((steps) => {
        if (own !== opening.current) {
          return;
        }
        setOpened((current) => ({
          ...current,
          // Without steps the page's timer asks again.
          [id]: { steps, final: final && steps !== null },
        }));
        setLoading(false);
      });
  };

  return { isOpen, steps: opened ? opened.steps : [], loading, toggle };
}
