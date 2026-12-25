"use client";

import type { ReactNode } from "react";
import { ExplainedText } from "@/components/ui/explained-text";
import { GroupHeading } from "@/components/workflow/group-heading";
import { BELOW_MD_QUERY, useMediaQuery } from "@/hooks/use-mobile";
import {
  lowLatencyUseText,
  PREVIOUS_PERIOD,
  previousAverageText,
  slowestRunHref,
  slowestRunText,
  workflowAverageText,
} from "@/lib/analytics/run-times-view";
import type {
  RunTimesMetric,
  SlowestWorkflow,
  TimeRange,
} from "@/lib/analytics/types";
import { cn } from "@/lib/utils";
import { NewTabLink } from "./new-tab-link";

const USED_NAME = "Used when Low latency was on";

function UsedName({ className }: { className?: string }): ReactNode {
  return (
    <ExplainedText
      className={className}
      text="Of the runs with Low latency on, how many used it."
    >
      {USED_NAME}
    </ExplainedText>
  );
}

type ListProps = {
  workflows: SlowestWorkflow[];
  metric: RunTimesMetric;
  range: TimeRange;
  showsUse: boolean;
};

function WorkflowLink({ workflow }: { workflow: SlowestWorkflow }): ReactNode {
  return (
    <NewTabLink
      className="text-foreground text-sm"
      href={`/workflows/${encodeURIComponent(workflow.workflowId)}`}
    >
      {workflow.workflowName}
    </NewTabLink>
  );
}

function SlowestRunLink({
  workflow: { slowestRun },
  metric,
}: {
  workflow: SlowestWorkflow;
  metric: RunTimesMetric;
}): ReactNode {
  return (
    <NewTabLink href={slowestRunHref(slowestRun)}>
      {slowestRunText(slowestRun, metric)}
    </NewTabLink>
  );
}

function WorkflowTable({
  workflows,
  metric,
  range,
  showsUse,
}: ListProps): ReactNode {
  const previous = PREVIOUS_PERIOD[range].long;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-foreground/70 text-sm tabular-nums">
        <thead>
          <tr className="border-b text-xs">
            <th className="py-2 pr-4 font-medium">Workflow</th>
            <th className="py-2 pr-4 font-medium">Runs</th>
            <th className="py-2 pr-4 font-medium">Average</th>
            <th className="whitespace-nowrap py-2 pr-4 font-medium">
              {previous.charAt(0).toUpperCase() + previous.slice(1)}
            </th>
            <th className="whitespace-nowrap py-2 pr-4 font-medium">
              Slowest run
            </th>
            {showsUse ? (
              <th className="py-2 text-right font-medium">
                <UsedName className="text-right" />
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {workflows.map((workflow) => (
            <tr
              className="border-b last:border-b-0"
              data-testid="slowest-workflow"
              key={workflow.workflowId}
            >
              <td className="max-w-60 py-2 pr-4">
                <WorkflowLink workflow={workflow} />
              </td>
              <td className="py-2 pr-4">
                {workflow.runCount.toLocaleString("en-US")}
              </td>
              <td className="whitespace-nowrap py-2 pr-4 text-foreground">
                {workflowAverageText(workflow, metric)}
              </td>
              <td className="whitespace-nowrap py-2 pr-4">
                {previousAverageText(workflow, metric)}
              </td>
              <td className="whitespace-nowrap py-2 pr-4">
                <SlowestRunLink metric={metric} workflow={workflow} />
              </td>
              {showsUse ? (
                <td className="whitespace-nowrap py-2 text-right">
                  {lowLatencyUseText(workflow)}
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function WorkflowBlocks({ workflows, metric, showsUse }: ListProps): ReactNode {
  return (
    <ul className="text-foreground/70 text-xs tabular-nums">
      {workflows.map((workflow) => (
        <li
          className="border-t py-2.5"
          data-testid="slowest-workflow"
          key={workflow.workflowId}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <WorkflowLink workflow={workflow} />
            </div>
            <span className="shrink-0 text-foreground text-sm">
              {workflowAverageText(workflow, metric)}
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <span className="flex items-center gap-1">
              {workflow.runCount.toLocaleString("en-US")}{" "}
              {workflow.runCount === 1 ? "run" : "runs"} · slowest
              <SlowestRunLink metric={metric} workflow={workflow} />
            </span>
            {workflow.previousAverageMs === null ? null : (
              <span>was {previousAverageText(workflow, metric)}</span>
            )}
          </div>
          {showsUse && workflow.lowLatencyRequestedCount > 0 ? (
            <div>
              <UsedName />:{" "}
              <span className="whitespace-nowrap">
                {lowLatencyUseText(workflow)}
              </span>
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** One line under a graph: the slowest workflow, or opened all five. */
export function SlowestWorkflows({
  isOpen,
  onToggle,
  ...props
}: ListProps & { isOpen: boolean; onToggle: () => void }): ReactNode {
  const isNarrow = useMediaQuery(BELOW_MD_QUERY);
  const slowest = props.workflows.at(0);
  if (!slowest) {
    return null;
  }
  return (
    <div className="border-t pt-2" data-testid="slowest-workflows">
      <GroupHeading
        isOpen={isOpen}
        name="Slowest workflows"
        onToggle={onToggle}
        value={
          isOpen ? null : (
            <>
              <span className="min-w-0 truncate text-foreground/70">
                {slowest.workflowName}
              </span>
              <span className="shrink-0">
                {workflowAverageText(slowest, props.metric)}
              </span>
            </>
          )
        }
        valueClassName="flex min-w-0 shrink items-center gap-2 pl-2"
      />
      {isOpen ? (
        <div className={cn("pl-5.5", isNarrow && "pt-1")}>
          {isNarrow ? (
            <WorkflowBlocks {...props} />
          ) : (
            <WorkflowTable {...props} />
          )}
        </div>
      ) : null}
    </div>
  );
}
