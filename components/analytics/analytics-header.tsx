"use client";

import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { RefreshCw } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { WARNING_TEXT } from "@/components/ui/notice";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { AnalyticsPart } from "@/lib/analytics/parts";
import type { TimeRange } from "@/lib/analytics/types";
import {
  analyticsCards,
  analyticsCustomEndAtom,
  analyticsCustomStartAtom,
  analyticsExecutions,
  analyticsRangeAtom,
  analyticsRefreshCountAtom,
  analyticsRpc,
  analyticsRuns,
  analyticsRunsStateAtom,
  analyticsWaitStageAtom,
} from "@/lib/atoms/analytics";
import { cn } from "@/lib/utils";
import { DateRangeFilter } from "./date-range-filter";

const RANGE_OPTIONS: Array<{ value: TimeRange; label: string }> = [
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
];

function formatTimeAgo(loadedAt: number): string {
  const seconds = Math.floor((Date.now() - loadedAt) / 1000);

  if (seconds < 5) {
    return "just now";
  }
  if (seconds < 60) {
    return `${seconds}s ago`;
  }

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }

  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

type AnalyticsHeaderProps = {
  onRefetch: () => Promise<void>;
  /** The parts on the screen, which the text beside Refresh is about. */
  shownParts: readonly AnalyticsPart[];
};

/** The state of the page as a whole, from the parts on the screen. */
function useShownParts(shownParts: readonly AnalyticsPart[]): {
  isLoading: boolean;
  /** In place of the age, when something could not be loaded. */
  note: string | null;
  /** Whether that is only because it took too long. */
  isTooLate: boolean;
  /** Some data is from before an update that failed. */
  isOutdated: boolean;
  /** When the oldest part was loaded. */
  loadedAt: number | null;
} {
  const cards = useAtomValue(analyticsCards.view);
  const executions = useAtomValue(analyticsExecutions.view);
  const rpc = useAtomValue(analyticsRpc.view);
  const runs = useAtomValue(analyticsRuns.view);
  const runsState = useAtomValue(analyticsRunsStateAtom);
  const views = { cards, executions, rpc, runs: { ...runs, state: runsState } };
  const shown = shownParts.map((part) => views[part]);

  const failed = shown.filter((view) => view.state === "failed");
  const isLoading = shown.some((view) => view.state === "loading");
  let note: string | null = null;
  if (!isLoading && failed.length > 0) {
    note = failed.length === shown.length ? "Not loaded" : "Not all loaded";
  }
  const times = shown.map((view) => view.loadedAt ?? Number.POSITIVE_INFINITY);
  const oldest = Math.min(...times);
  return {
    isLoading,
    note,
    // A page of runs that took too long has no failure of its own.
    isTooLate: failed.every(
      ({ failure }) => failure === null || failure.kind === "timeout"
    ),
    isOutdated: shown.some(
      (view) => view.state === "loaded" && view.failure !== null
    ),
    loadedAt: Number.isFinite(oldest) ? oldest : null,
  };
}

/** What a screen reader hears of a load the reader waits for. */
function LoadStatus({
  isBusy,
  note,
  isOutdated,
}: {
  isBusy: boolean;
  note: string | null;
  isOutdated: boolean;
}): React.ReactNode {
  const isLong = useAtomValue(analyticsWaitStageAtom) === 2;
  const wasBusy = useRef(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (isBusy) {
      wasBusy.current = true;
      setMessage(
        isLong
          ? "Still loading. A lot of data can take longer to load."
          : "Loading analytics."
      );
    } else if (wasBusy.current) {
      wasBusy.current = false;
      const finished = isOutdated ? "Not updated." : "Loading finished.";
      setMessage(note ? `${note}.` : finished);
    } else if (note) {
      // A filter can fail without a sign of loading before.
      setMessage(`${note}.`);
    } else if (!isOutdated) {
      // An automatic update may have loaded what was missing.
      setMessage((current) => (current.startsWith("Not") ? "" : current));
    }
  }, [isBusy, isLong, note, isOutdated]);

  return (
    <span className="sr-only" data-testid="analytics-status" role="status">
      {message}
    </span>
  );
}

export function AnalyticsHeader({
  onRefetch,
  shownParts,
}: AnalyticsHeaderProps): React.ReactNode {
  const [range, setRange] = useAtom(analyticsRangeAtom);
  const setCustomStart = useSetAtom(analyticsCustomStartAtom);
  const setCustomEnd = useSetAtom(analyticsCustomEndAtom);
  const countRefresh = useSetAtom(analyticsRefreshCountAtom);
  const [refreshing, setRefreshing] = useState(false);
  const { isLoading, note, isTooLate, isOutdated, loadedAt } =
    useShownParts(shownParts);
  const waitStage = useAtomValue(analyticsWaitStageAtom);
  const noteColor = isTooLate ? WARNING_TEXT : "text-red-600 dark:text-red-400";
  const [, tick] = useReducer((count: number) => count + 1, 0);
  // State rather than a ref so the Custom popover re-renders once it exists.
  const [rangeNav, setRangeNav] = useState<HTMLElement | null>(null);

  // Update the "time ago" display every 5 seconds
  useEffect(() => {
    const interval = setInterval(tick, 5000);
    return (): void => clearInterval(interval);
  }, []);

  const handleRefresh = useCallback(async (): Promise<void> => {
    if (refreshing) {
      return;
    }
    setRefreshing(true);
    countRefresh((count) => count + 1);
    try {
      await onRefetch();
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, onRefetch, countRefresh]);

  const handleRangeChange = useCallback(
    (value: TimeRange): void => {
      // A preset and a hand-picked window are the same setting, so choosing one
      // has to drop the other or the range would keep the stale dates.
      setCustomStart(null);
      setCustomEnd(null);
      setRange(value);
    },
    [setRange, setCustomStart, setCustomEnd]
  );

  const rangeButtons = useMemo(
    () =>
      RANGE_OPTIONS.map((option) => (
        <Button
          key={option.value}
          onClick={() => handleRangeChange(option.value)}
          size="sm"
          variant={range === option.value ? "default" : "outline"}
        >
          {option.label}
        </Button>
      )),
    [range, handleRangeChange]
  );

  return (
    <header className="flex flex-wrap items-center gap-3">
      <div className="mr-auto flex items-center gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Analytics</h1>
      </div>

      {/* On phones the range buttons get a row of their own under the title,
          and refresh moves up beside the title. It stays after them in the
          DOM, so Tab reaches it last there: putting it first would move that
          mismatch to wider screens, where the order matches the screen.

          From sm the two are one group beside the title, moving under it
          together when they do not fit. Inside the group the range buttons
          wrap first (the nav can shrink to its widest button), so refresh
          stays on Custom's row and only takes a row of its own when even
          that does not fit. */}
      <div className="contents sm:flex sm:flex-wrap sm:items-end sm:gap-3">
        <nav
          aria-label="Time range"
          className="order-last flex w-full flex-wrap items-center gap-1 sm:order-none sm:w-auto sm:min-w-min sm:grow sm:basis-0"
          ref={setRangeNav}
        >
          {rangeButtons}
          <DateRangeFilter phoneAnchor={rangeNav} />
        </nav>

        <div className="flex items-center gap-3">
          <Tooltip>
            <TooltipTrigger asChild>
              {/* Not disabled while it loads: that would take the focus away. */}
              <Button
                aria-disabled={refreshing}
                aria-label="Refresh data"
                className={cn(refreshing && "opacity-50")}
                onClick={() => {
                  handleRefresh().catch(() => {
                    /* failures are kept with each part */
                  });
                }}
                size="icon-sm"
                variant="outline"
              >
                <RefreshCw
                  className={cn(
                    "size-4 motion-reduce:animate-none",
                    // From a second on, so a fast answer does not flicker.
                    (refreshing || (isLoading && waitStage > 0)) &&
                      "animate-spin"
                  )}
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Load the latest numbers</TooltipContent>
          </Tooltip>

          {/* As wide as its longest wording, so ticking from "just now" to
            "59m ago" never moves refresh to another row and back. */}
          <span
            className={cn(
              "min-w-24 whitespace-nowrap text-xs tabular-nums",
              note === null ? "text-foreground/70" : noteColor
            )}
            data-testid="analytics-updated"
          >
            {note ??
              (loadedAt === null || isLoading
                ? null
                : `Updated ${formatTimeAgo(loadedAt)}`)}
          </span>
          <LoadStatus
            isBusy={isLoading || refreshing}
            isOutdated={isOutdated}
            note={note}
          />
        </div>
      </div>
    </header>
  );
}
