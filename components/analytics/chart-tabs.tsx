"use client";

import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  ANALYTICS_CHART_VIEWS,
  type AnalyticsChartView,
} from "@/lib/analytics/chart-view";
import { cn } from "@/lib/utils";

/** The chart's choices. Where they do not fit they scroll, with a fade at the cut edge. */
export function ChartTabs({
  view,
  onSelect,
}: {
  view: AnalyticsChartView;
  onSelect: (view: string) => void;
}): ReactNode {
  const scroller = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState({ left: false, right: false });

  const measure = useCallback((): void => {
    const box = scroller.current;
    if (!box) {
      return;
    }
    const left = box.scrollLeft > 1;
    const right = box.scrollLeft + box.clientWidth < box.scrollWidth - 1;
    setCut((current) =>
      current.left === left && current.right === right
        ? current
        : { left, right }
    );
  }, []);

  // Not scrollIntoView: that could scroll the page too.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new choice moves into view
  useEffect(() => {
    const box = scroller.current;
    const chosen = box?.querySelector<HTMLElement>('[data-state="active"]');
    if (box && chosen) {
      const middle = chosen.offsetLeft + chosen.offsetWidth / 2;
      box.scrollLeft = middle - box.clientWidth / 2;
    }
    measure();
  }, [view, measure]);

  useEffect(() => {
    // The list too: it changes width with the font and the short names.
    const observer = new ResizeObserver(measure);
    for (const element of [scroller.current, scroller.current?.firstChild]) {
      if (element instanceof Element) {
        observer.observe(element);
      }
    }
    return (): void => observer.disconnect();
  }, [measure]);

  return (
    <Tabs className="max-w-full" onValueChange={onSelect} value={view}>
      <div
        className={cn(
          "relative overflow-x-auto rounded-lg [scrollbar-width:none]!",
          cut.left && "mask-l-from-85%",
          cut.right && "mask-r-from-85%"
        )}
        data-testid="chart-tabs"
        onScroll={measure}
        ref={scroller}
      >
        <TabsList aria-label="Chart">
          {ANALYTICS_CHART_VIEWS.map((option) => (
            <TabsTrigger
              className="flex-none"
              key={option.value}
              value={option.value}
            >
              <span className="sm:hidden">{option.shortLabel}</span>
              <span className="hidden sm:inline">{option.label}</span>
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
    </Tabs>
  );
}
