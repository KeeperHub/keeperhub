"use client";

import { useStore } from "jotai";
import { useCallback, useRef } from "react";
import { analyticsWaitAtom, type WaitStage } from "@/lib/atoms/analytics";

/** From here on, a shorter period may help a request that failed. */
export const SLOW_MS = 5000;

/** After these waits the refresh icon turns, and a screen reader hears that it still loads. */
const WAIT_STAGES: [ms: number, stage: WaitStage][] = [
  [1000, 1],
  [SLOW_MS, 2],
];

type Wait = { period: string; loads: number; stop: () => void };

const NO_WAIT: Wait = { period: "", loads: 0, stop: () => undefined };

/** Times how long the reader waits. */
export function useWaitTimer(): {
  /** Starts it, or joins the one for the same period. Returns its end. */
  startWait: (period: string) => () => void;
  stopWait: () => void;
} {
  const store = useStore();
  const waitRef = useRef(NO_WAIT);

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

  const stopWait = useCallback((): void => {
    waitRef.current.stop();
    waitRef.current = NO_WAIT;
  }, []);

  return { startWait, stopWait };
}
