"use client";

import { useAtomValue } from "jotai";
import { Activity, CheckCircle2, Clock, Fuel, Info } from "lucide-react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { ExplainedText } from "@/components/ui/explained-text";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  formatGasExactEth,
  formatGasSplit,
  walletShareWei,
} from "@/lib/analytics/format-gas";
import type { PartFailure } from "@/lib/analytics/parts";
import { shownAverage } from "@/lib/analytics/run-times-view";
import {
  analyticsCards,
  analyticsRangeAtom,
  analyticsWaitStageAtom,
} from "@/lib/atoms/analytics";
import {
  NOT_LANDED_LATER,
  SKIPPED_BILLING_TEXT,
} from "@/lib/errors/execution-status";
import { cn } from "@/lib/utils";
import { formatAverageDuration } from "@/lib/workflow/run-line";
import { ExactFigure } from "./exact-figure";
import {
  COMPARISON_LABELS,
  computeDelta,
  cutPercent,
  DeltaDisplay,
  percentText,
} from "./period-comparison";

// Shown on Total Runs, where a user notices runs are missing: skipped and not
// landed runs are neither a success nor a failure, so they belong in no rate.
export const SKIPPED_TOOLTIP = `Runs that finished, successfully or not, over this period. Runs still in flight, runs you cancelled, skipped runs and not landed runs are excluded. A skipped run is one where the trigger fired but the run did not start (the plan's monthly execution limit was reached, the workflow uses an action your plan does not include, a pay-as-you-go charge could not be collected, or the workflow cannot run, for example it was turned off or its schedule was removed), a Block trigger set to skip while running fired while the previous run was still going, a bundle step found an earlier run's bundle still in flight, or an earlier run's public copy not mined yet, and sent nothing (the run's other steps still ran, and may have sent transactions), or a bundle step is waiting: its Not before time was still too far ahead, so it sent nothing. Refusals of one workflow for the same reason share one skipped run per hour, and the skips behind one running run share one skipped run, so the skipped count can be lower than the number of refused or skipped triggers. They do not count toward your success rate. ${SKIPPED_BILLING_TEXT} A run marked Not landed finished, but a bundle in it was not seen in its target blocks: neither a success nor a failure, but it still counts toward your plan's runs. ${NOT_LANDED_LATER}`;

const AVERAGE_EXECUTION_HELP =
  "Average Execution of all runs, also direct and older ones. It can differ from Execution times, which counts only runs with a recorded start.";

const CARD_HEADS = {
  totalRuns: {
    label: "Total Runs",
    icon: <Activity className="size-5" />,
    iconClassName: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  },
  successRate: {
    label: "Success Rate",
    icon: <CheckCircle2 className="size-5" />,
    iconClassName: "bg-green-500/10 text-green-600 dark:text-green-400",
  },
  avgDuration: {
    label: "Avg Execution",
    icon: <Clock className="size-5" />,
    iconClassName: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
  },
  gasSpent: {
    label: "Gas Spent",
    icon: <Fuel className="size-5" />,
    iconClassName: "bg-purple-500/10 text-purple-600 dark:text-purple-400",
  },
} as const;

/** A card without its number: a grey block, or why there is none. */
function PendingCard({
  head,
  failure,
  isFirst,
  note,
}: {
  /** The first one has a line under its number, and keeps the room for it. */
  isFirst: boolean;
  head: (typeof CARD_HEADS)[keyof typeof CARD_HEADS];
  /** Null while it loads. */
  failure: PartFailure | null;
  note?: string | null;
}): ReactNode {
  return (
    <Card>
      <CardContent className="pt-0">
        <div
          className={cn(
            "flex items-start justify-between gap-3",
            isFirst && "min-h-19 xl:min-h-18"
          )}
        >
          <div className="min-w-0 space-y-1">
            <p className="text-foreground/70 text-sm">{head.label}</p>
            {failure ? (
              <>
                <p className="text-sm">Not loaded</p>
                <p className="text-xs">
                  {failure.kind === "refused"
                    ? "Reload the page."
                    : "Click refresh at the top."}
                </p>
              </>
            ) : (
              <div className="h-8 w-24 animate-pulse rounded bg-muted motion-reduce:animate-none xl:h-7" />
            )}
            {note ? <p className="text-xs">{note}</p> : null}
          </div>
          <div
            className={cn(
              "flex size-10 shrink-0 items-center justify-center rounded-lg",
              head.iconClassName
            )}
          >
            {head.icon}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

type KpiBreakdownLine = {
  key: string;
  text: string;
  highlighted?: boolean;
  /** Shown on hover, for figures the headline rounds. */
  exact?: string;
};

function BreakdownLine({ line }: { line: KpiBreakdownLine }): ReactNode {
  const className = cn(
    "text-xs font-medium",
    line.highlighted ? "text-green-600 dark:text-green-400" : "text-foreground"
  );
  return (
    <ExactFigure
      as="p"
      className={className}
      data={{ "data-kpi-line": line.key }}
      exact={line.exact}
      text={line.text}
    />
  );
}

export type KpiCardProps = {
  cardKey: string;
  icon: ReactNode;
  label: string;
  value: string;
  delta: number | null;
  deltaTooltip?: string;
  invertDeltaColor?: boolean;
  iconClassName?: string;
  breakdown?: readonly KpiBreakdownLine[];
  tooltip?: string;
  /** What the label itself explains, with a dotted underline. */
  labelHelp?: string;
  /** Shown on hover over the headline, for values the display rounds. */
  exactValue?: string;
};

export function KpiCard({
  cardKey,
  icon,
  label,
  value,
  delta,
  deltaTooltip,
  invertDeltaColor = false,
  iconClassName,
  breakdown,
  tooltip,
  labelHelp,
  exactValue,
}: KpiCardProps): ReactNode {
  return (
    <Card data-kpi={cardKey} data-testid="kpi-card">
      <CardContent className="pt-0">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-1">
              {labelHelp ? (
                <ExplainedText
                  className="-my-1 min-h-0 py-1 text-foreground/70 text-sm"
                  text={labelHelp}
                >
                  {label}
                </ExplainedText>
              ) : (
                <p className="text-sm text-foreground/70">{label}</p>
              )}
              {tooltip ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      aria-label={`About ${label}`}
                      className="inline-flex items-center text-foreground/70 transition-colors hover:text-foreground"
                      type="button"
                    >
                      <Info className="size-3" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs">
                    {tooltip}
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {exactValue ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      className="cursor-help whitespace-nowrap text-left font-bold text-2xl tracking-tight xl:text-xl"
                      data-exact={exactValue}
                      data-testid="kpi-value"
                      type="button"
                    >
                      {value}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs font-mono text-xs">
                    {exactValue}
                  </TooltipContent>
                </Tooltip>
              ) : (
                <p
                  className="whitespace-nowrap font-bold text-2xl tracking-tight xl:text-xl"
                  data-testid="kpi-value"
                >
                  {value}
                </p>
              )}
              <DeltaDisplay
                delta={delta}
                invertColor={invertDeltaColor}
                tooltip={deltaTooltip}
              />
            </div>
            {breakdown && breakdown.length > 0 ? (
              <div className="space-y-0.5">
                {breakdown.map((line) => (
                  <BreakdownLine key={line.key} line={line} />
                ))}
              </div>
            ) : null}
          </div>
          <div
            className={cn(
              "flex size-10 shrink-0 items-center justify-center rounded-lg",
              iconClassName ?? "bg-primary/10 text-primary"
            )}
          >
            {icon}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export function KpiCards(): ReactNode {
  const { data: summary, state, failure } = useAtomValue(analyticsCards.view);
  const waitStage = useAtomValue(analyticsWaitStageAtom);
  const range = useAtomValue(analyticsRangeAtom);

  const cards = useMemo(() => {
    if (!summary) {
      return null;
    }

    const versus = COMPARISON_LABELS[range];
    const deltaTooltip = (metric: string): string =>
      `Change in ${metric} compared with ${versus}.`;

    const prev = summary.previousPeriod;
    const skippedCount = summary.skippedCount;
    const notLandedCount = summary.notLandedCount;
    const excludedLines = [
      ...(skippedCount > 0
        ? [{ key: "skipped", text: `${skippedCount.toLocaleString()} skipped` }]
        : []),
      ...(notLandedCount > 0
        ? [
            {
              key: "not-landed",
              text: `${notLandedCount.toLocaleString()} not landed`,
            },
          ]
        : []),
    ];

    const totalRunsDelta = prev
      ? computeDelta(summary.totalRuns, prev.totalRuns)
      : null;

    const currentRate = cutPercent(summary.successRate * 100);
    const prevRate =
      prev && prev.totalRuns > 0
        ? cutPercent((prev.successCount / prev.totalRuns) * 100)
        : 0;
    const successRateDelta = prev ? computeDelta(currentRate, prevRate) : null;

    const durationDelta =
      prev?.avgDurationMs !== null &&
      prev?.avgDurationMs !== undefined &&
      summary.avgDurationMs !== null
        ? computeDelta(
            shownAverage(summary.avgDurationMs),
            shownAverage(prev.avgDurationMs)
          )
        : null;

    const totalGasWei = summary.totalGasWei;
    const sponsoredGasWei = summary.sponsoredGasWei;
    const walletGasWei = walletShareWei(totalGasWei, sponsoredGasWei);

    const gasDelta = prev
      ? computeDelta(Number(totalGasWei), Number(prev.totalGasWei))
      : null;

    const hasSponsoredGas = sponsoredGasWei !== "0" && sponsoredGasWei !== "";
    const gas = formatGasSplit(walletGasWei, sponsoredGasWei);

    return [
      {
        key: "total-runs",
        ...CARD_HEADS.totalRuns,
        value: summary.totalRuns.toLocaleString(),
        delta: totalRunsDelta,
        deltaTooltip: deltaTooltip("total runs"),
        invertDeltaColor: false,
        breakdown: excludedLines.length > 0 ? excludedLines : undefined,
        tooltip: SKIPPED_TOOLTIP,
      },
      {
        key: "success-rate",
        ...CARD_HEADS.successRate,
        value: percentText(summary.successRate * 100),
        delta: successRateDelta,
        deltaTooltip: deltaTooltip("success rate"),
        invertDeltaColor: false,
      },
      {
        key: "avg-duration",
        ...CARD_HEADS.avgDuration,
        labelHelp: AVERAGE_EXECUTION_HELP,
        value: formatAverageDuration(summary.avgDurationMs),
        delta: durationDelta,
        deltaTooltip: deltaTooltip("average Execution"),
        invertDeltaColor: true,
      },
      {
        key: "gas-spent",
        ...CARD_HEADS.gasSpent,
        value: gas.total,
        delta: gasDelta,
        deltaTooltip: deltaTooltip("total gas spent"),
        invertDeltaColor: true,
        exactValue: formatGasExactEth(totalGasWei),
        breakdown: hasSponsoredGas
          ? ([
              {
                key: "wallet",
                text: `${gas.wallet} from wallet`,
                exact: formatGasExactEth(walletGasWei),
              },
              {
                key: "sponsored",
                text: `${gas.sponsored} sponsored`,
                highlighted: true,
                exact: formatGasExactEth(sponsoredGasWei),
              },
            ] as const)
          : undefined,
        tooltip: hasSponsoredGas
          ? "Total gas your automations spent on-chain this period, split by who paid. 'From wallet' comes out of your wallet balance. 'Sponsored' is covered by KeeperHub on supported networks."
          : "Total gas your automations spent on-chain this period, paid from your wallet balance.",
      },
    ] as const;
  }, [summary, range]);

  return (
    <div
      className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
      data-ready={String(state === "loaded")}
      data-state={state}
      data-testid="kpi-cards"
    >
      {cards
        ? null
        : Object.values(CARD_HEADS).map((head, index) => (
            <PendingCard
              failure={state === "failed" ? failure : null}
              head={head}
              isFirst={index === 0}
              key={head.label}
              note={
                index === 0 && state === "loading" && waitStage === 2
                  ? "A lot of data can take longer."
                  : null
              }
            />
          ))}
      {cards?.map((card) => (
        <KpiCard
          breakdown={"breakdown" in card ? card.breakdown : undefined}
          cardKey={card.key}
          delta={card.delta}
          deltaTooltip={card.deltaTooltip}
          exactValue={"exactValue" in card ? card.exactValue : undefined}
          icon={card.icon}
          iconClassName={card.iconClassName}
          invertDeltaColor={card.invertDeltaColor}
          key={card.key}
          label={card.label}
          labelHelp={"labelHelp" in card ? card.labelHelp : undefined}
          tooltip={"tooltip" in card ? card.tooltip : undefined}
          value={card.value}
        />
      ))}
    </div>
  );
}
