"use client";

import { useCallback, useRef } from "react";

/** A request on its way. A second one for the same answer waits for it too. */
type Flight = {
  id: string;
  controller: AbortController;
  done: Promise<Outcome>;
};

/** `kept`: it failed, but the part still shows its earlier data. */
export type Outcome = "ok" | "failed" | "kept";

type Flights = {
  /** Joins the request for the same answer, or replaces the one for another. */
  fly: (
    name: string,
    id: string,
    run: (signal: AbortSignal, isCurrent: () => boolean) => Promise<Outcome>
  ) => Promise<Outcome>;
  abort: (name: string) => void;
  abortAll: () => void;
};

/** The page's running requests, at most one per name. */
export function useFlights(): Flights {
  const flightsRef = useRef(new Map<string, Flight>());

  const fly = useCallback(
    (
      name: string,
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

  const abort = useCallback(
    (name: string): void => flightsRef.current.get(name)?.controller.abort(),
    []
  );

  const abortAll = useCallback((): void => {
    for (const flight of flightsRef.current.values()) {
      flight.controller.abort();
    }
    flightsRef.current.clear();
  }, []);

  return { fly, abort, abortAll };
}
