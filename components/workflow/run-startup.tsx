"use client";

import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { LowLatencyUpgradeButton } from "@/components/billing/low-latency-upgrade";
import { Button } from "@/components/ui/button";
import { ExplainedText, TOOLTIP_SURFACE } from "@/components/ui/explained-text";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { measuredDuration } from "@/lib/workflow/run-line";
import {
  clockTime,
  type Latency,
  latencyOf,
  type RunWithTimes,
  type StartupOffer,
  type StartupPart,
  startupPartHelp,
  startupParts,
  startupSentence,
} from "@/lib/workflow/run-startup";
import { LatencyIcon, StartTypeLabel } from "./start-type-label";

const DOCS_URL = "https://docs.keeperhub.com/keeper-runs/startup";

/** Why Low latency was not used, else what the two latencies are. */
function docsUrl(run: RunWithTimes): string {
  const reason = run.lowLatencyFallbackReason;
  return reason && reason !== "not_requested"
    ? `${DOCS_URL}#why-no-warm-runner-was-available`
    : `${DOCS_URL}#standard-latency-and-low-latency`;
}

function PartRow({
  part,
  help,
  stoppedBarClass,
}: {
  part: StartupPart;
  help: string;
  /** The colour of the run's status, for the part it stopped in. */
  stoppedBarClass: string;
}): ReactNode {
  const timed = "word" in part ? null : part;
  const isCounting = timed?.state === "counting";
  return (
    <li>
      <div className="flex items-baseline gap-2 text-xs tabular-nums">
        <ExplainedText
          className={timed ? undefined : "text-foreground/70"}
          text={help}
        >
          {part.name}
        </ExplainedText>
        {timed?.state === "stopped" && <span>· stopped</span>}
        {timed ? (
          <>
            <span className="ml-auto text-foreground/70">
              {clockTime(timed.at)}
            </span>
            <span
              aria-hidden={isCounting ? true : undefined}
              className="min-w-12 text-right"
            >
              {measuredDuration(timed.lengthMs)}
            </span>
            {isCounting && (
              <span className="sr-only">not finished yet</span>
            )}
          </>
        ) : (
          <span className="ml-auto text-foreground/70">
            {"word" in part && part.word}
          </span>
        )}
      </div>
      <div
        aria-hidden="true"
        className="mt-1 h-1 overflow-hidden rounded-full bg-foreground/10"
      >
        {timed && (
          <div
            className={cn(
              "h-full min-w-1 rounded-full",
              timed.state === "stopped" ? stoppedBarClass : "bg-foreground/50"
            )}
            style={{
              // A part at the very end still shows its smallest bar.
              marginLeft: `min(${timed.from * 100}%, calc(100% - 4px))`,
              width: `${(timed.to - timed.from) * 100}%`,
            }}
          />
        )}
      </div>
    </li>
  );
}

/** Opens the setting, or links to the run in its workflow, in a new tab. */
export type TurnOn = (() => void) | { href: string };

/** One row under Startup: closed it names the benefit, open the fact about Runner start. */
export function StartupOfferRow({
  offer,
  isStartupOpen,
  onTurnOn,
}: {
  offer: StartupOffer;
  isStartupOpen: boolean;
  onTurnOn: TurnOn;
}): ReactNode {
  return (
    <div
      className={cn(
        // Where both do not fit beside each other, the button goes under the text.
        "flex min-h-6 flex-wrap items-center justify-between gap-x-2 gap-y-1 pb-1 pl-5.5 text-xs",
        isStartupOpen && "pt-1"
      )}
      data-testid="startup-offer"
    >
      <span className="text-foreground/70">
        {isStartupOpen ? "Can be under 1s" : "Faster startup"}
      </span>
      {offer === "get" ? (
        <LowLatencyUpgradeButton />
      ) : (
        <Tooltip>
          <TooltipTrigger asChild>
            {typeof onTurnOn === "function" ? (
              <Button
                className="gap-1"
                onClick={onTurnOn}
                size="xs"
                type="button"
                variant="outline"
              >
                Turn on <StartTypeLabel className="gap-1" latency="low" />
              </Button>
            ) : (
              <Button asChild className="gap-1" size="xs" variant="outline">
                <a
                  aria-label="Turn on Low latency, opens in a new tab"
                  href={onTurnOn.href}
                  rel="noopener"
                  target="_blank"
                >
                  Turn on <StartTypeLabel className="gap-1" latency="low" />
                  <ExternalLink aria-hidden="true" className="size-3" />
                </a>
              </Button>
            )}
          </TooltipTrigger>
          <TooltipContent className={cn(TOOLTIP_SURFACE, "max-w-xs")}>
            {typeof onTurnOn === "function"
              ? "Opens the setting."
              : "Opens this run in its workflow. If Low latency is still off, you can turn it on there, under Startup."}{" "}
            Applies to future runs.
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

function latencyValue(run: RunWithTimes, latency: Latency): string {
  if (latency === "standard") {
    return "Standard";
  }
  return run.startState === "waiting" ? "Low if available" : "Low";
}

/** What the Startup group of an opened run shows. */
export function RunStartup({
  run,
  now,
  stoppedBarClass,
  planLacksIt,
}: {
  run: RunWithTimes;
  now: number;
  stoppedBarClass: string;
  planLacksIt: boolean;
}): ReactNode {
  const latency = latencyOf(run, planLacksIt);
  const sentence = startupSentence(run, planLacksIt);
  return (
    <div className="space-y-3 pb-1 pl-5.5" data-testid="run-startup">
      {sentence && (
        <div className="space-y-0.5 text-xs">
          {latency && (
            <div className="flex min-h-6 items-center justify-between gap-2">
              <span className="text-foreground/70">Startup latency</span>
              <span className="flex items-center gap-1.5">
                <LatencyIcon latency={latency} />
                {latencyValue(run, latency)}
              </span>
            </div>
          )}
          <p className="text-foreground/70">
            {sentence}{" "}
            <a
              aria-label="Learn more about Low latency, opens in a new tab"
              className="whitespace-nowrap text-foreground underline underline-offset-2"
              href={docsUrl(run)}
              rel="noopener noreferrer"
              target="_blank"
            >
              Learn more
            </a>
          </p>
        </div>
      )}
      <ul className="space-y-2">
        {startupParts(run, now).map((part) => (
          <PartRow
            help={startupPartHelp(part.name, run)}
            key={part.name}
            part={part}
            stoppedBarClass={stoppedBarClass}
          />
        ))}
      </ul>
    </div>
  );
}
