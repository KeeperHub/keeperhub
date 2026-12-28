"use client";

import { Check, Copy } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { useCallback, useMemo, useState } from "react";
import {
  StepRpcEndpoint,
  StepRpcEndpointsInline,
} from "@/components/rpc/step-rpc-endpoint";
import { TOOLTIP_SURFACE } from "@/components/ui/explained-text";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  OpenedRunTimes,
  RunCause,
} from "@/components/workflow/opened-run-times";
import {
  getStatusDotClass,
  getStatusIcon,
} from "@/components/workflow/status-circle";
import {
  IterationHeader,
  STEP_INSET,
  StepCircle,
  StepLine,
  StepRail,
} from "@/components/workflow/step-line";
import { useFeatureLock } from "@/hooks/use-features";
import { STATUS_DISPLAY } from "@/lib/analytics/status-display";
import type { StepLog, UnifiedRun } from "@/lib/analytics/types";
import { getCustomerRunErrorMessage } from "@/lib/errors/customer-message";
import {
  type ChainDisplay,
  useChainDisplay,
} from "@/lib/hooks/use-chain-display";
import { useCopiedFlag } from "@/lib/hooks/use-copied-flag";
import { useOrgAccess } from "@/lib/hooks/use-org-access";
import { cn } from "@/lib/utils";
import { LOW_LATENCY_START_FEATURE_ID } from "@/lib/workflow/execution-priority";
import {
  buildChildLogsLookup,
  type ChildLogsLookup,
  FOR_EACH_GROUP_TYPE,
  groupLogsByIteration,
  hasFailedStep,
  type IterationGroup,
  iterationsLengthMs,
} from "@/lib/workflow/nodes/for-each/iteration-grouping";
import { runPath } from "@/lib/workflow/run-links";
import { statusText } from "@/lib/workflow/run-status-text";

const LEADING_ZEROS_RE = /^0+(?=\d)/;
const TRAILING_ZEROS_RE = /0+$/;
const NON_DIGIT_RE = /\D/;

// Exact native amount from the wei integer string (no float rounding), for the
// expanded per-step rows where we show the complete gas.
function formatWeiToDecimal(wei: string): string {
  const padded = wei.padStart(19, "0");
  const intPart = padded.slice(0, -18).replace(LEADING_ZEROS_RE, "");
  const frac = padded.slice(-18).replace(TRAILING_ZEROS_RE, "");
  return frac ? `${intPart}.${frac}` : intPart;
}

function formatGasNativeExact(
  wei: string | null,
  network: string | null,
  chains: ChainDisplay
): string | null {
  if (!wei || wei === "0" || NON_DIGIT_RE.test(wei)) {
    return null;
  }
  return `${formatWeiToDecimal(wei)} ${chains.gasSymbol(network)}`.trimEnd();
}

/**
 * Whether retention has taken this run's step logs. The run row
 * lives far longer than its steps, so an empty step list is an expected state
 * for an old run and a real signal for a recent one - the UI has to tell those
 * apart rather than showing one blank for both.
 *
 * Only workflow runs have step logs. A direct execution carries its network and
 * gas on its own row, which retention never touches, so it can never be in this
 * state no matter how old it is.
 *
 * This explains an empty cell. It must never blank a populated one: the cutoff
 * says step logs are gone, and the cells below read more than step logs -
 * sponsored gas comes from the credit ledger, which no pass deletes.
 */
export function stepLogsExpired(
  run: UnifiedRun,
  cutoff?: string | null
): boolean {
  if (!cutoff || run.source !== "workflow") {
    return false;
  }
  return new Date(run.startedAt).getTime() < new Date(cutoff).getTime();
}

export const STEP_LOGS_EXPIRED_MESSAGE =
  "Step details for this run are past your plan's log retention window and have been removed.";

function CopyErrorButton({ text }: { text: string }): ReactNode {
  const [copied, markCopied] = useCopiedFlag();

  const handleCopy = useCallback(
    (event: MouseEvent): void => {
      event.stopPropagation();
      markCopied(text);
    },
    [markCopied, text]
  );

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          aria-label="Copy error message"
          className="shrink-0 rounded p-0.5 text-foreground/70 transition hover:text-foreground"
          onClick={handleCopy}
          type="button"
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        </button>
      </TooltipTrigger>
      <TooltipContent className={TOOLTIP_SURFACE}>
        {copied ? "Copied" : "Copy error"}
      </TooltipContent>
    </Tooltip>
  );
}

type Step = Omit<StepLog, "startedAt"> & { startedAt: Date };

/** Step rows say "completed" or "failed" where they came from a direct run. */
function stepStatus(status: string): { status: string; label: string } {
  if (status === "success" || status === "completed") {
    return { status: "success", label: statusText("success").word };
  }
  if (status === "error" || status === "failed") {
    return { status: "error", label: statusText("error").word };
  }
  return { status, label: statusText(status).word };
}

/** Network, gas and RPC endpoint, and the error, each under the name. */
function StepDetails({ step }: { step: Step }): ReactNode {
  const chains = useChainDisplay();
  const gas = formatGasNativeExact(step.gasCostWei, step.network, chains);
  return (
    <>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-foreground/70 empty:hidden">
        {step.network ? <span>{chains.name(step.network)}</span> : null}
        {gas ? <span className="wrap-anywhere">{gas}</span> : null}
        {step.sponsored ? (
          <span className="rounded bg-green-500/10 px-1 py-0.5 text-[0.625rem] text-green-700 dark:text-green-400">
            sponsored
          </span>
        ) : null}
        <StepRpcEndpoint linked step={step} />
        <StepRpcEndpointsInline step={step} />
      </div>
      {step.error ? (
        <div className="mt-1 flex items-start gap-1 text-red-700 dark:text-red-400">
          <span className="max-h-40 min-w-0 overflow-y-auto wrap-anywhere">
            {step.error}
          </span>
          <CopyErrorButton text={step.error} />
        </div>
      ) : null}
    </>
  );
}

type StepRowProps = {
  step: Step;
  isFirst: boolean;
  isLast: boolean;
  nested: boolean;
  hasFailedChild?: boolean;
  children?: ReactNode;
};

function StepRow({
  step,
  isFirst,
  isLast,
  nested,
  hasFailedChild = false,
  children,
}: StepRowProps): ReactNode {
  const { status, label } = stepStatus(hasFailedChild ? "error" : step.status);
  return (
    <li className="relative" data-testid="analytics-step">
      <StepRail isFirst={isFirst} isLast={isLast} nested={nested} />
      <div
        className={cn(
          "relative py-2 text-xs",
          STEP_INSET[nested ? "nested" : "top"].text
        )}
      >
        <StepLine
          circle={
            <StepCircle
              className={getStatusDotClass(status)}
              nested={nested}
              title={label}
            >
              {getStatusIcon(status)}
            </StepCircle>
          }
          durationMs={step.durationMs}
          name={step.nodeName || step.nodeType}
          showFullName
          spokenStatus={label}
          startedAt={step.startedAt}
        />
        <StepDetails step={step} />
      </div>
      {children}
    </li>
  );
}

/**
 * Whether steps of the loops inside can be under the wrong iteration. Their
 * loop's settings are not here, so its iterations may have run at the same time.
 */
function mayMixInnerSteps(iterations: IterationGroup<Step>[]): boolean {
  const withLoopInside = iterations.filter(({ logs }) =>
    logs.some((log) => log.nodeType === "For Each")
  );
  return withLoopInside.length > 1;
}

function LoopIterations({
  iterations,
  isMixed,
  lookup,
  nested,
}: {
  /** The steps may belong to another iteration, so no length is right. */
  isMixed: boolean;
  iterations: IterationGroup<Step>[];
  lookup: ChildLogsLookup<Step>;
  nested: boolean;
}): ReactNode {
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const toggle = (index: number): void =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(index)) {
        next.add(index);
      }
      return next;
    });
  return iterations.map(({ iterationIndex, logs }) => (
    <div key={iterationIndex}>
      <IterationHeader
        durationMs={
          isMixed
            ? null
            : iterationsLengthMs([{ iterationIndex, logs }], lookup)
        }
        hasError={hasFailedStep(logs, lookup)}
        isExpanded={open.has(iterationIndex)}
        iterationIndex={iterationIndex}
        nested={nested}
        onToggle={() => toggle(iterationIndex)}
      />
      {open.has(iterationIndex) ? (
        <StepList isInsideMixed={isMixed} logs={logs} lookup={lookup} nested />
      ) : null}
    </div>
  ));
}

/** The steps in order, with a loop's steps under their iterations. */
function StepList({
  logs,
  lookup,
  isInsideMixed = false,
  nested,
}: {
  /** These steps may belong to another iteration of the loop around them. */
  isInsideMixed?: boolean;
  logs: Step[];
  lookup: ChildLogsLookup<Step>;
  nested: boolean;
}): ReactNode {
  const entries = groupLogsByIteration(logs, lookup);
  return (
    <ul>
      {entries.map((entry, index) => {
        const isFirst = index === 0;
        const isLast = index === entries.length - 1;
        if (entry.type !== FOR_EACH_GROUP_TYPE) {
          return (
            <StepRow
              isFirst={isFirst}
              isLast={isLast}
              key={entry.log.id}
              nested={nested}
              step={entry.log}
            />
          );
        }
        const { forEachLog, iterations, collectLog } = entry;
        const isMixed = isInsideMixed || mayMixInnerSteps(iterations);
        // The loop's own step ends at once, so its length is its iterations'.
        const ownMs =
          iterations.length > 0
            ? iterationsLengthMs(iterations, lookup)
            : forEachLog.durationMs;
        const loop = (
          <StepRow
            hasFailedChild={iterations.some(({ logs: own }) =>
              hasFailedStep(own, lookup)
            )}
            isFirst={isFirst}
            isLast={isLast && collectLog === null}
            key={forEachLog.id}
            nested={nested}
            step={{ ...forEachLog, durationMs: isInsideMixed ? null : ownMs }}
          >
            <LoopIterations
              isMixed={isMixed}
              iterations={iterations}
              lookup={lookup}
              nested={nested}
            />
          </StepRow>
        );
        return collectLog === null
          ? loop
          : [
              loop,
              <StepRow
                isFirst={false}
                isLast={isLast}
                key={collectLog.id}
                nested={nested}
                step={collectLog}
              />,
            ];
      })}
    </ul>
  );
}

/** A skipped or not landed run says why in `error`; it is not a failure. */
function outcomeNoteOf(run: UnifiedRun): string | null {
  return run.status === "skipped" || run.status === "not_landed"
    ? run.error
    : null;
}

function RunMessage({ run }: { run: UnifiedRun }): ReactNode {
  const note = outcomeNoteOf(run);
  const message = getCustomerRunErrorMessage(run) ?? note;
  return message ? (
    <div className="flex items-start gap-2 text-foreground/70 text-xs">
      <span
        className="max-h-40 min-w-0 overflow-y-auto wrap-anywhere"
        data-testid={note ? "run-outcome-note" : "run-error"}
      >
        {message}
      </span>
      <CopyErrorButton text={message} />
    </div>
  ) : null;
}

type OpenedRunStepsProps = {
  run: UnifiedRun;
  /** Null when they could not be read. */
  steps: StepLog[] | null;
  loadingSteps: boolean;
  retentionCutoff?: string | null;
};

/** The steps, or why there are none. */
export function OpenedRunSteps({
  run,
  steps,
  loadingSteps,
  retentionCutoff,
}: OpenedRunStepsProps): ReactNode {
  const logs = useMemo(
    () =>
      (steps ?? [])
        .map((step) => ({ ...step, startedAt: new Date(step.startedAt) }))
        .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime()),
    [steps]
  );
  const lookup = useMemo(() => buildChildLogsLookup(logs), [logs]);
  if (logs.length > 0) {
    return (
      <div className="max-w-140">
        <StepList logs={logs} lookup={lookup} nested={false} />
      </div>
    );
  }
  if (loadingSteps) {
    return (
      <div className="space-y-3 py-2 pl-5.5">
        {["first", "second", "third"].map((key) => (
          <div
            className="h-3 w-40 animate-pulse rounded bg-foreground/10"
            key={key}
          />
        ))}
      </div>
    );
  }
  let reason = "No step logs available";
  if (stepLogsExpired(run, retentionCutoff)) {
    reason = STEP_LOGS_EXPIRED_MESSAGE;
  } else if (steps === null) {
    reason = "Could not load the steps. Close and open the row to try again.";
  }
  return <p className="py-2 pl-5.5 text-foreground/70 text-xs">{reason}</p>;
}

/** What an opened row shows: the same as the body of a run's card. */
export function OpenedRun({
  isDeleted,
  ...props
}: OpenedRunStepsProps & { isDeleted: boolean }): ReactNode {
  const { run, steps, loadingSteps } = props;
  const { canEdit } = useOrgAccess();
  const { locked } = useFeatureLock(LOW_LATENCY_START_FEATURE_ID);
  const [startupOpen, setStartupOpen] = useState<boolean>();
  if (run.source === "direct") {
    return (
      <div className="pl-5.5">
        {run.error ? (
          <RunMessage run={run} />
        ) : (
          <p className="text-foreground/70 text-xs">No step logs available</p>
        )}
      </div>
    );
  }
  const hasSteps = steps !== null && steps.length > 0;
  const hasNoStart =
    run.startState === "waiting" || run.startState === "never_started";
  // With steps the failed one says it; an outcome is the run's own.
  const showMessage =
    outcomeNoteOf(run) !== null || !(hasSteps || loadingSteps);
  return (
    <div className="space-y-3">
      <RunCause run={run} triggerConfig={undefined} />
      {showMessage && <RunMessage run={run} />}
      <div className="max-w-140">
        <OpenedRunTimes
          onStartupOpenChange={setStartupOpen}
          onTurnOn={{ href: runPath(run.workflowId ?? "", run.id) }}
          planLacksIt={locked}
          run={run}
          // The list does not have the setting of today; the linked run does.
          settingToday={
            canEdit && run.workflowId && !isDeleted ? "standard" : null
          }
          startupOpen={startupOpen}
          steps={hasNoStart && !hasSteps ? null : <OpenedRunSteps {...props} />}
          // The list does not know when only transactions are still checked.
          stepsEndedAt={null}
          stoppedBarClass={STATUS_DISPLAY[run.status].dot}
        />
      </div>
    </div>
  );
}
