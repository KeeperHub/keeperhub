"use client";

import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { LowLatencyUpgradeButton } from "@/components/billing/low-latency-upgrade";
import { Button } from "@/components/ui/button";
import { ExplainedText, TOOLTIP_SURFACE } from "@/components/ui/explained-text";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useFeatureLock } from "@/hooks/use-features";
import { cn } from "@/lib/utils";
import { LOW_LATENCY_START_FEATURE_ID } from "@/lib/workflow/execution-priority";
import { startupLength } from "@/lib/workflow/run-line";
import {
  clockTime,
  latencyOf,
  type RunWithTimes,
  type StartupPart,
  startupAction,
  startupPartHelp,
  startupParts,
  startupSentence,
} from "@/lib/workflow/run-startup";
import { StartTypeLabel } from "./start-type-label";

const LOW_LATENCY_DOCS_URL =
  "https://docs.keeperhub.com/keeper-runs/startup#why-no-warm-runner-was-available";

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
              {startupLength(timed.lengthMs)}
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

type RunStartupProps = {
  run: RunWithTimes;
  now: number;
  stoppedBarClass: string;
  /** The reader may change this workflow. */
  canEdit: boolean;
  /** The workflow's trigger has the setting, and it is off today. */
  isOffToday: boolean;
  /** Opens the setting: here, or with a link in a new tab. */
  onTurnOn: (() => void) | { href: string };
};

/** What the Startup group of an opened run shows. */
export function RunStartup({
  run,
  now,
  stoppedBarClass,
  canEdit,
  isOffToday,
  onTurnOn,
}: RunStartupProps): ReactNode {
  const { canOffer, locked } = useFeatureLock(LOW_LATENCY_START_FEATURE_ID);
  const latency = latencyOf(run);
  const sentence = startupSentence(run, locked);
  const action = startupAction(run, {
    canOffer,
    planLacksIt: locked,
    canEdit,
    canTurnOn: canEdit && isOffToday,
  });
  return (
    <div className="space-y-2 pb-1 pl-5.5" data-testid="run-startup">
      {latency && (
        <div className="flex min-h-6 flex-wrap items-center justify-between gap-2 text-xs">
          <StartTypeLabel latency={latency} />
          {action === "turn-on" && (
            <Tooltip>
              <TooltipTrigger asChild>
                {typeof onTurnOn === "function" ? (
                  <Button
                    onClick={onTurnOn}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    Turn on Low latency
                  </Button>
                ) : (
                  <Button asChild size="xs" variant="outline">
                    <a
                      aria-label="Turn on Low latency, opens in a new tab"
                      href={onTurnOn.href}
                      rel="noopener"
                      target="_blank"
                    >
                      Turn on Low latency
                      <ExternalLink aria-hidden="true" className="size-3" />
                    </a>
                  </Button>
                )}
              </TooltipTrigger>
              <TooltipContent className={cn(TOOLTIP_SURFACE, "max-w-xs")}>
                Opens the setting. Applies to future runs.
              </TooltipContent>
            </Tooltip>
          )}
          {action === "get" && (
            <LowLatencyUpgradeButton label="Get Low latency" />
          )}
          {action === "upgrade" && <LowLatencyUpgradeButton label="Upgrade" />}
          {action === "learn-more" && (
            <Button asChild size="xs" variant="outline">
              <a
                aria-label="Learn more about warm runners, opens in a new tab"
                href={LOW_LATENCY_DOCS_URL}
                rel="noopener noreferrer"
                target="_blank"
              >
                Learn more
                <ExternalLink aria-hidden="true" className="size-3" />
              </a>
            </Button>
          )}
        </div>
      )}
      {sentence && <p className="text-foreground/70 text-xs">{sentence}</p>}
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
