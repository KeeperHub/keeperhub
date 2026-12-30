"use client";

import { useAtomValue } from "jotai";
import { BarChart3 } from "lucide-react";
import { useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { useEffect, useMemo, useRef } from "react";
import { FullPageAuthGate } from "@/components/full-page-auth-gate";
import {
  AnalyticsChartView,
  CHART_VIEW_PARAM,
  parseChartView,
} from "@/lib/analytics/chart-view";
import type { AnalyticsPart } from "@/lib/analytics/parts";
import {
  analyticsExecutions,
  analyticsGateAtom,
  analyticsProjectIdAtom,
  analyticsRpc,
  analyticsSummaryAtom,
} from "@/lib/atoms/analytics";
import { useSession } from "@/lib/auth-client";
import { AnalyticsChart } from "./analytics-chart";
import { AnalyticsHeader } from "./analytics-header";
import { EmptyState } from "./empty-state";
import { KpiCards } from "./kpi-cards";
import { RunsFilters } from "./runs-filters";
import { RunsTable } from "./runs-table";
import { useAnalytics } from "./use-analytics";

const GATE_PAUSE_MS = 10_000;
const CARDS_ONLY: AnalyticsPart[] = ["cards"];

/** What this page loads and shows; the run times graphs load on their own. */
function partsOf(view: AnalyticsChartView): AnalyticsPart[] {
  switch (view) {
    case AnalyticsChartView.EXECUTIONS:
      return ["cards", "executions", "runs"];
    case AnalyticsChartView.RPC:
      return ["cards", "rpc", "runs"];
    default:
      return ["cards", "runs"];
  }
}

function AuthGate({ error }: { error: string }): ReactNode {
  return (
    <FullPageAuthGate
      error={error}
      icon={BarChart3}
      orgDescription="Create or join an organization to start tracking workflow executions."
      signInDescription="Sign in to your account to access execution analytics and gas tracking."
      signInTitle="Sign in to view analytics"
    />
  );
}

export function AnalyticsPage(): ReactNode {
  const { data: session, isPending } = useSession();
  const summary = useAtomValue(analyticsSummaryAtom);
  const projectId = useAtomValue(analyticsProjectIdAtom);
  const gate = useAtomValue(analyticsGateAtom);
  const view = parseChartView(useSearchParams().get(CHART_VIEW_PARAM));
  const hasNoData =
    projectId === null &&
    summary !== null &&
    summary.totalRuns === 0 &&
    summary.activeRuns === 0;
  const shownParts = useMemo(
    () => (hasNoData ? CARDS_ONLY : partsOf(view)),
    [hasNoData, view]
  );
  const { refetch } = useAnalytics(shownParts);
  const executions = useAtomValue(analyticsExecutions.view);
  const rpc = useAtomValue(analyticsRpc.view);
  const isChartLoading =
    (shownParts.includes("executions") && executions.state === "loading") ||
    (shownParts.includes("rpc") && rpc.state === "loading");

  // Asks once more, and for each new session, but not without a pause.
  const lastAsked = useRef<{ session: unknown; at: number } | null>(null);
  useEffect(() => {
    const last = lastAsked.current;
    const isAllowed =
      last?.session !== session || Date.now() - last.at > GATE_PAUSE_MS;
    if (session?.user && gate && isAllowed) {
      lastAsked.current = { session, at: Date.now() };
      refetch().catch(() => {
        // failures are kept with each part
      });
    }
  }, [session, gate, refetch]);

  if (isPending) {
    return null;
  }

  const isAnonymous = !session?.user || session.user.isAnonymous;
  if (isAnonymous || gate === "AUTH_REQUIRED") {
    return <AuthGate error="AUTH_REQUIRED" />;
  }

  if (gate === "ORG_REQUIRED") {
    return <AuthGate error={gate} />;
  }

  if (hasNoData) {
    return (
      <div className="pointer-events-auto fixed inset-0 overflow-y-auto bg-sidebar">
        <div className="transition-[margin-left] duration-200 ease-out md:ml-[var(--nav-content-offset,var(--nav-sidebar-width,60px))]">
          <div className="flex flex-col gap-6 p-6 pt-[calc(5rem+var(--app-banner-height,0px))]">
            <AnalyticsHeader onRefetch={refetch} shownParts={shownParts} />
            <EmptyState />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="pointer-events-auto fixed inset-0 overflow-y-auto bg-sidebar">
      <div className="transition-[margin-left] duration-200 ease-out md:ml-[var(--nav-content-offset,var(--nav-sidebar-width,60px))]">
        <div className="flex flex-col gap-6 p-6 pt-[calc(5rem+var(--app-banner-height,0px))]">
          <AnalyticsHeader onRefetch={refetch} shownParts={shownParts} />

          <KpiCards />
          <AnalyticsChart />

          <RunsFilters />
          <RunsTable isChartLoading={isChartLoading} />
        </div>
      </div>
    </div>
  );
}
