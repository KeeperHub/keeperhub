"use client";

import { useAtom, useAtomValue, useSetAtom } from "jotai";
import {
  Ban,
  Check,
  ChevronDown,
  ChevronRight,
  CircleOff,
  Clock,
  Copy,
  ExternalLink,
  Hourglass,
  Loader2,
  Play,
  SkipForward,
  TriangleAlert,
  X,
} from "lucide-react";
import Image from "next/image";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { JSX } from "react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  StepRpcEndpoint,
  StepRpcEndpoints,
} from "@/components/rpc/step-rpc-endpoint";
import { toChecksumAddress } from "@/lib/address-utils";
import { api, type ExecutionSummary } from "@/lib/api-client";
import { authClient } from "@/lib/auth-client";
import { getCustomerRunErrorMessage } from "@/lib/errors/customer-message";
import {
  NOT_LANDED_LATER,
  type NodeExecutionStatus,
} from "@/lib/errors/execution-status";
import {
  type RefusalFixLink,
  refusalFixHref,
  refusalFixLink,
  shownRefusal,
} from "@/lib/notifications/failure-alerts/view-types";
import {
  fallbackNotSentText,
  LOOP_PASS_PAID_TEXT,
  loopPassEntryOf,
  loopPassPaidRunText,
  NOT_LANDED_STEP_POINTER,
  NOT_MINED_YET_TEXT,
  type NodeOutcome,
  nodeOutcomeOf,
  notIncludedReasonText,
  publicPendingSentence,
  STEP_OUTCOME_TEXT,
  type StepOutcome,
  settledPendingReason,
  skippedBehindPublicCopy,
  skippedStepSentence,
  skippedStepTitle,
  stepOutcomeTitle,
  stepPassesOf,
  unconfirmedRunNote,
  waitingStepLabel,
  waitingStepTitle,
} from "@/lib/workflow/executor/run-outcome-keys";
import {
  OUTPUT_DISPLAY_CONFIGS,
  type OutputDisplayConfig,
} from "@/lib/output-display-configs";
import type { RpcEndpointUsageView } from "@/lib/analytics/types";
import type { RpcOrigin } from "@/lib/rpc/engine/types";
import { cn } from "@/lib/utils";
import { startSerialPoll } from "@/lib/utils/serial-poll";
import {
  appendPage,
  type ExecutionPage,
  emptyExecutionPage,
  mergeFirstPage,
  nextPageSize,
  replacePage,
} from "@/lib/workflow/execution-page-merge";
import {
  buildChildLogsLookup,
  type ChildLogsLookup,
  FOR_EACH_GROUP_TYPE,
  groupLogsByIteration,
  type IterationGroup,
} from "@/lib/workflow/nodes/for-each/iteration-grouping";
import {
  formatStoredBytes,
  isTruncatedOutput,
  MAX_STORED_OUTPUT_BYTES,
} from "@/lib/workflow/output-limits";
import { refusalSummary } from "@/lib/workflow/refusal-summary";
import { runLogsDue } from "@/lib/workflow/run-polling";
import {
  groupWaitingRuns,
  WAITING_STEPS_HEADING,
  type WaitingGroup,
  waitingChipText,
  waitingDetails,
  waitingRowLine,
  waitingRowTitle,
} from "@/lib/workflow/waiting-run-groups";
import {
  exactDuration,
  parseDurationMs,
  shortDuration,
} from "@/lib/workflow/run-line";
import {
  EXECUTION_PRIORITY_FIELD,
  LOW_LATENCY_START_FEATURE_ID,
  LOW_LATENCY_TRIGGER_TYPES,
  readExecutionPriority,
} from "@/lib/workflow/execution-priority";
import {
  clockTime,
  latencyOf,
  runLineOf,
  shownRunStatus,
  startupSentence,
} from "@/lib/workflow/run-startup";
import {
  currentWorkflowIdAtom,
  type ExecutionLogEntry,
  executionLogsAtom,
  focusStartupPriorityAtom,
  isWorkflowOwnerAtom,
  nodesAtom,
  propertiesPanelActiveTabAtom,
  runsRefreshTriggerAtom,
  selectedEdgeAtom,
  selectedExecutionIdAtom,
  selectedNodeAtom,
  workflowDeletedAtAtom,
} from "@/lib/workflow/store";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { useFeatureLock } from "@/hooks/use-features";
import { GroupArrow } from "./group-heading";
import { OpenedRunTimes, RunCause } from "./opened-run-times";
import { RunCardHeader, runCardStepCount } from "./run-card-header";
import { VersionPill } from "./run-pill";

type ExecutionLog = {
  id: string;
  nodeId: string;
  nodeName: string;
  nodeType: string;
  status: NodeExecutionStatus;
  startedAt: Date;
  completedAt: Date | null;
  duration: string | null;
  input?: unknown;
  output?: unknown;
  error: string | null;
  iterationIndex: number | null;
  forEachNodeId: string | null;
  rpcOrigin: RpcOrigin | null;
  rpcConfigId: string | null;
  rpcConfigName: string | null;
  rpcFailedOver: boolean | null;
  rpcEndpoints: RpcEndpointUsageView[];
  // A bundle step's shown outcome, from its output and its run.
  outcome?: NodeOutcome;
  // Another step of the run started after this one.
  laterStepRan?: boolean;
  // A pending step's line once its run settled without it (dropped, replaced, a day passed).
  settledReason?: string;
  // Not included, while the run lists a late landing of one of its loop-back passes.
  loopPassPaid?: true;
  // That landing's step name: the row's own, else the run's entry's.
  loopPassStep?: string;
};

type WorkflowExecution = ExecutionSummary;

// Runs fetched per page. The panel keeps every page it has loaded and polls
// only the first one, so this bounds what each poll costs.
const RUNS_PAGE_SIZE = 20;
const RUNS_POLL_INTERVAL_MS = 2000;

type WorkflowRunsProps = {
  isActive?: boolean;
  onRefreshRef?: React.MutableRefObject<(() => Promise<void>) | null>;
  onStartRun?: (executionId: string) => void;
};

// Helper to get the output display config for a node type
function getOutputConfig(nodeType: string): OutputDisplayConfig | undefined {
  return OUTPUT_DISPLAY_CONFIGS[nodeType];
}

// Helper to extract the displayable value from output based on config
function getOutputDisplayValue(
  output: unknown,
  config: OutputDisplayConfig
): string | undefined {
  if (typeof output !== "object" || output === null) {
    return;
  }
  const value = (output as Record<string, unknown>)[config.field];
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return;
}

// Fallback: detect if output is a base64 image (for legacy support)
function isBase64ImageOutput(output: unknown): output is { base64: string } {
  return (
    typeof output === "object" &&
    output !== null &&
    "base64" in output &&
    typeof (output as { base64: unknown }).base64 === "string" &&
    (output as { base64: string }).base64.length > 100 // Base64 images are large
  );
}

// A sponsored on-chain step carries `sponsored: true` in its output (set by the
// web3 step cores when Turnkey's gas station covered the gas).
function isSponsoredOutput(output: unknown): boolean {
  return (
    typeof output === "object" &&
    output !== null &&
    "sponsored" in output &&
    (output as { sponsored?: unknown }).sponsored === true
  );
}

// Helper to convert execution logs to a map by nodeId for the global atom.
// For nodes that appear multiple times (e.g., For Each body nodes),
// this intentionally keeps only the last entry -- used by template
// autocomplete which only needs the most recent output.
function createExecutionLogsMap(
  logs: ExecutionLog[]
): Record<string, ExecutionLogEntry> {
  const logsMap: Record<string, ExecutionLogEntry> = {};
  // Any entry of the node (a For Each iteration too); the badge adds it only when Not included.
  const loopPassPaid = new Set(
    logs.filter((log) => log.loopPassPaid).map((log) => log.nodeId)
  );
  for (const log of logs) {
    logsMap[log.nodeId] = {
      nodeId: log.nodeId,
      nodeName: log.nodeName,
      nodeType: log.nodeType,
      status: log.status,
      output: log.output,
      ...(loopPassPaid.has(log.nodeId) && { loopPassPaid: true }),
    };
  }
  return logsMap;
}

// Regex for Ethereum addresses (40 hex chars) and tx hashes (64 hex chars)
const ETH_HEX_REGEX = /^0x[a-fA-F0-9]{40,}$/;

// Solana base58 addresses (32-44 chars) and tx signatures (86-88 chars).
// Restricted to those two length bands (a 45-85 char base58 string is neither)
// to narrow false positives; base58 excludes 0/O/I/l so it never collides with
// 0x-prefixed hex. This is only a format gate — the copy/link treatment is
// additionally restricted to values that appear in linkMap (see below), so
// arbitrary base58-shaped strings render as plain text.
const SOLANA_BASE58_REGEX =
  /^(?:[1-9A-HJ-NP-Za-km-z]{32,44}|[1-9A-HJ-NP-Za-km-z]{86,88})$/;

// Helper to check if a string is a URL
function isUrl(str: string): boolean {
  try {
    const url = new URL(str);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

// Inline copy button for use inside JSON output
function InlineCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      className="ml-1 inline-flex align-middle text-muted-foreground hover:text-foreground"
      onClick={async (e) => {
        e.stopPropagation();
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
      title="Copy"
      type="button"
    >
      {copied ? (
        <Check className="h-3 w-3 text-green-600" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </button>
  );
}

// Known link field to value field pairings.
// When both fields exist, the link field is hidden from display
// and its URL is shown as an icon next to the value field.
const LINK_FIELD_PAIRS: Record<string, string> = {
  transactionLink: "transactionHash",
  addressLink: "address",
  contractAddressLink: "contractAddress",
  recipientAddressLink: "recipientAddress",
};

// Pre-process output data: strip link fields and build a value-to-URL map
function processDataForDisplay(data: unknown): {
  displayData: unknown;
  linkMap: Map<string, string>;
} {
  const linkMap = new Map<string, string>();

  if (typeof data !== "object" || data === null) {
    return { displayData: data, linkMap };
  }

  const obj = data as Record<string, unknown>;

  // Collect link URLs for paired fields
  for (const [linkField, valueField] of Object.entries(LINK_FIELD_PAIRS)) {
    const linkValue = obj[linkField];
    const fieldValue = obj[valueField];
    if (typeof linkValue === "string" && typeof fieldValue === "string") {
      linkMap.set(fieldValue, linkValue);
    }
  }

  // Build filtered data: always strip known link fields from display
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key in LINK_FIELD_PAIRS) {
      continue;
    }
    filtered[key] = value;
  }

  return { displayData: filtered, linkMap };
}

// Component to render JSON with clickable links and inline action icons
function JsonWithLinks({ data }: { data: unknown }) {
  const { displayData, linkMap } = processDataForDisplay(data);
  const jsonString = JSON.stringify(displayData, null, 2);

  // Split by quoted strings to preserve structure
  // Capture URLs, hex hashes/addresses (0x + 40+ hex chars), and other quoted strings
  // Uses (?:[^"\\]|\\.)* to correctly skip escaped quotes inside JSON values
  const parts = jsonString.split(
    /("https?:\/\/(?:[^"\\]|\\.)+"|"0x[a-fA-F0-9]{40,}"|"(?:[^"\\]|\\.)*")/g
  );

  return (
    <>
      {parts.map((part, partIndex) => {
        if (part.startsWith('"') && part.endsWith('"')) {
          const innerValue = part.slice(1, -1);

          // URL values: clickable link + copy + external link icons
          if (isUrl(innerValue)) {
            return (
              <span
                className="inline-flex items-center"
                key={`u-${innerValue}`}
              >
                <a
                  className="text-blue-500 underline hover:text-blue-400"
                  href={innerValue}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {part}
                </a>
                <InlineCopyButton text={innerValue} />
                <a
                  className="ml-1 inline-flex align-middle text-muted-foreground hover:text-foreground"
                  href={innerValue}
                  rel="noopener noreferrer"
                  target="_blank"
                  title="View on explorer"
                >
                  <ExternalLink className="h-3 w-3" />
                </a>
              </span>
            );
          }

          // Ethereum addresses (40 hex) or tx hashes (64 hex): copy + optional link icons
          if (ETH_HEX_REGEX.test(innerValue)) {
            const looksLikeAddress = innerValue.length === 42;
            const displayValue = looksLikeAddress
              ? toChecksumAddress(innerValue)
              : innerValue;
            const explorerUrl = linkMap.get(innerValue);
            // Truncate: 0x + first 6 hex chars + ... + last 6 hex chars
            const truncated = `${displayValue.slice(0, 8)}...${displayValue.slice(-6)}`;
            return (
              <span
                className="inline-flex items-center"
                key={`h-${innerValue}-${partIndex}`}
              >
                {`"${truncated}"`}
                <InlineCopyButton text={displayValue} />
                {explorerUrl && (
                  <a
                    className="ml-1 inline-flex align-middle text-muted-foreground hover:text-foreground"
                    href={explorerUrl}
                    rel="noopener noreferrer"
                    target="_blank"
                    title="View on explorer"
                  >
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </span>
            );
          }

          // Solana addresses / tx signatures (base58): copy + explorer link.
          // Only decorate values that appear in linkMap (a known address/tx
          // field), so arbitrary base58-shaped strings render as plain text.
          if (SOLANA_BASE58_REGEX.test(innerValue) && linkMap.has(innerValue)) {
            const explorerUrl = linkMap.get(innerValue);
            const truncated = `${innerValue.slice(0, 6)}...${innerValue.slice(-6)}`;
            return (
              <span
                className="inline-flex items-center"
                key={`s-${innerValue}-${partIndex}`}
              >
                {`"${truncated}"`}
                <InlineCopyButton text={innerValue} />
                {explorerUrl && (
                  <a
                    className="ml-1 inline-flex align-middle text-muted-foreground hover:text-foreground"
                    href={explorerUrl}
                    rel="noopener noreferrer"
                    target="_blank"
                    title="View on explorer"
                  >
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </span>
            );
          }
        }
        return part;
      })}
    </>
  );
}

// Reusable copy button component
function CopyButton({
  data,
  isError = false,
}: {
  data: unknown;
  isError?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const text = isError ? String(data) : JSON.stringify(data, null, 2);
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      console.error("Failed to copy:", error);
    }
  };

  return (
    <Button
      className="h-7 px-2"
      onClick={handleCopy}
      size="sm"
      type="button"
      variant="ghost"
    >
      {copied ? (
        <Check className="h-3 w-3 text-green-600" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </Button>
  );
}

// Collapsible section component
function CollapsibleSection({
  title,
  children,
  defaultExpanded = false,
  copyData,
  isError = false,
  externalLink,
}: {
  title: string;
  children: React.ReactNode;
  defaultExpanded?: boolean;
  copyData?: unknown;
  isError?: boolean;
  externalLink?: string;
}) {
  const [isOpen, setIsOpen] = useState(defaultExpanded);

  return (
    <div>
      <div className="mb-2 flex w-full items-center justify-between">
        <button
          className="flex items-center gap-1.5"
          onClick={() => setIsOpen(!isOpen)}
          type="button"
        >
          {isOpen ? (
            <ChevronDown className="h-3 w-3 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3 w-3 text-muted-foreground" />
          )}
          <span className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
            {title}
          </span>
        </button>
        <div className="flex items-center gap-1">
          {externalLink && (
            <Button asChild className="h-7 px-2" size="sm" variant="ghost">
              <a href={externalLink} rel="noopener noreferrer" target="_blank">
                <ExternalLink className="h-3 w-3" />
              </a>
            </Button>
          )}
          {copyData !== undefined && (
            <CopyButton data={copyData} isError={isError} />
          )}
        </div>
      </div>
      {isOpen && children}
    </div>
  );
}

// Component for rendering output with rich display support
// A step payload the server withheld because it is past the stored-output
// limit. There is nothing to expand: only the size is known.
function TruncatedDataNotice({
  title,
  bytes,
}: {
  title: string;
  bytes: number;
}) {
  return (
    <div className="rounded-lg border bg-muted/30 px-3 py-2 text-muted-foreground text-xs">
      {title} too large to display ({formatStoredBytes(bytes)}). The step
      output limit is {formatStoredBytes(MAX_STORED_OUTPUT_BYTES)}.
    </div>
  );
}

function OutputDisplay({
  output,
  input,
}: {
  output: unknown;
  input?: unknown;
}) {
  // Get actionType from input to look up the output config
  const actionType =
    typeof input === "object" && input !== null
      ? (input as Record<string, unknown>).actionType
      : undefined;
  const config =
    typeof actionType === "string" ? getOutputConfig(actionType) : undefined;
  const displayValue = config
    ? getOutputDisplayValue(output, config)
    : undefined;

  // Check for legacy base64 image
  const isLegacyBase64 = !config && isBase64ImageOutput(output);

  const renderRichResult = () => {
    if (config && displayValue) {
      switch (config.type) {
        case "image": {
          // Handle base64 images by adding data URI prefix if needed
          const imageSrc =
            config.field === "base64" && !displayValue.startsWith("data:")
              ? `data:image/png;base64,${displayValue}`
              : displayValue;
          return (
            <div className="overflow-hidden rounded-lg border bg-muted/50 p-3">
              <Image
                alt="Generated image"
                className="max-h-96 w-auto rounded"
                height={384}
                src={imageSrc}
                unoptimized
                width={384}
              />
            </div>
          );
        }
        case "video":
          return (
            <div className="overflow-hidden rounded-lg border bg-muted/50 p-3">
              <video
                className="max-h-96 w-auto rounded"
                controls
                src={displayValue}
              >
                <track kind="captions" />
              </video>
            </div>
          );
        case "url":
          return (
            <div className="overflow-hidden rounded-lg border bg-muted/50">
              <iframe
                className="h-96 w-full rounded"
                sandbox="allow-scripts allow-same-origin"
                src={displayValue}
                title="Output preview"
              />
            </div>
          );
        default:
          return null;
      }
    }

    // Fallback: legacy base64 image detection
    if (isLegacyBase64) {
      return (
        <div className="overflow-hidden rounded-lg border bg-muted/50 p-3">
          <Image
            alt="AI generated output"
            className="max-h-96 w-auto rounded"
            height={384}
            src={`data:image/png;base64,${(output as { base64: string }).base64}`}
            unoptimized
            width={384}
          />
        </div>
      );
    }

    return null;
  };

  const richResult = renderRichResult();
  const hasRichResult = richResult !== null;

  return (
    <>
      {/* Always show JSON output */}
      <CollapsibleSection copyData={output} title="Output">
        <pre className="overflow-auto rounded-lg border bg-muted/50 p-3 font-mono text-xs leading-relaxed">
          <JsonWithLinks data={output} />
        </pre>
      </CollapsibleSection>

      {/* Show rich result if available */}
      {hasRichResult && (
        <CollapsibleSection
          defaultExpanded
          externalLink={config?.type === "url" ? displayValue : undefined}
          title="Result"
        >
          {richResult}
        </CollapsibleSection>
      )}
    </>
  );
}


// Types and functions (ExecutionLog, IterationGroup, GroupedLogEntry,
// buildIterationGroups, groupLogsByIteration) imported from
// @/lib/workflow/nodes/for-each/iteration-grouping

/** Sum the duration (ms) of all logs in an iteration. */
function computeIterationDuration(
  logs: Array<{ duration: string | null }>
): number {
  let total = 0;
  for (const log of logs) {
    if (log.duration) {
      total += Number.parseInt(log.duration, 10);
    }
  }
  return total;
}

// Where a step's circle, its line and its text begin: arrows are at the left
// edge at every level, and a loop's steps move in once, however deep they are.
const STEP_INSET = {
  top: { circle: "left-5.5", line: "left-8", text: "pl-12.5" },
  nested: { circle: "left-12.5", line: "left-15", text: "pl-19.5" },
} as const;

/** Expand/collapse button for a single iteration with duration and error indicator. */
function IterationHeader({
  iterationIndex,
  isExpanded,
  hasError,
  durationMs,
  nested,
  onToggle,
}: {
  iterationIndex: number;
  isExpanded: boolean;
  hasError: boolean;
  durationMs: number;
  /** In a loop inside a loop. */
  nested: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      aria-expanded={isExpanded}
      className={cn(
        "relative flex min-h-8 w-full items-center gap-2 text-left text-xs transition-colors hover:bg-muted/50",
        STEP_INSET[nested ? "nested" : "top"].text
      )}
      onClick={onToggle}
      type="button"
    >
      <span className="absolute left-0">
        <GroupArrow isOpen={isExpanded} />
      </span>
      <span className="text-foreground/70">Iteration {iterationIndex + 1}</span>
      {hasError && (
        <>
          <X aria-hidden="true" className="size-3 text-destructive" />
          <span className="sr-only">failed</span>
        </>
      )}
      {durationMs > 0 && (
        <span
          className="ml-auto shrink-0 tabular-nums"
          title={exactDuration(durationMs)}
        >
          {shortDuration(durationMs)}
        </span>
      )}
    </button>
  );
}

/**
 * Render a For Each node with its iterations grouped and collapsible.
 */
function ForEachLogGroup({
  forEachLog,
  iterations,
  collectLog,
  lookup,
  expandedLogs,
  onToggleLog,
  getStatusIcon,
  getStatusDotClass,
  isFirst,
  isLast,
  nested = false,
}: {
  forEachLog: ExecutionLog;
  iterations: IterationGroup<ExecutionLog>[];
  collectLog: ExecutionLog | null;
  lookup: ChildLogsLookup<ExecutionLog>;
  expandedLogs: Set<string>;
  onToggleLog: (id: string) => void;
  getStatusIcon: (status: string) => JSX.Element;
  getStatusDotClass: (status: string) => string;
  isFirst: boolean;
  isLast: boolean;
  nested?: boolean;
}) {
  const [expandedIterations, setExpandedIterations] = useState<Set<number>>(
    new Set()
  );

  const toggleIteration = useCallback((index: number) => {
    setExpandedIterations((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  }, []);

  const hasContent = iterations.length > 0 || collectLog !== null;

  const hasAnyIterationError = iterations.some((iteration) =>
    iteration.logs.some((l) => l.status === "error")
  );
  const displayLog: ExecutionLog =
    hasAnyIterationError && forEachLog.status !== "error"
      ? { ...forEachLog, status: "error" as const }
      : forEachLog;

  const iterationsContent =
    iterations.length > 0 ? (
      <div>
        {iterations.map((iteration) => {
          const isIterExpanded = expandedIterations.has(iteration.iterationIndex);
          return (
            <div key={iteration.iterationIndex}>
              <IterationHeader
                durationMs={computeIterationDuration(iteration.logs)}
                hasError={iteration.logs.some((l) => l.status === "error")}
                isExpanded={isIterExpanded}
                iterationIndex={iteration.iterationIndex}
                nested={nested}
                onToggle={() => toggleIteration(iteration.iterationIndex)}
              />
              {isIterExpanded && (
                <div>
                  {groupLogsByIteration(iteration.logs, lookup).map(
                    (subEntry, subIdx, subEntries) => {
                      if (subEntry.type === FOR_EACH_GROUP_TYPE) {
                        return (
                          <ForEachLogGroup
                            collectLog={subEntry.collectLog}
                            expandedLogs={expandedLogs}
                            forEachLog={subEntry.forEachLog}
                            getStatusDotClass={getStatusDotClass}
                            getStatusIcon={getStatusIcon}
                            isFirst={subIdx === 0}
                            isLast={subIdx === subEntries.length - 1}
                            iterations={subEntry.iterations}
                            key={subEntry.forEachLog.id}
                            lookup={lookup}
                            nested
                            onToggleLog={onToggleLog}
                          />
                        );
                      }
                      return (
                        <ExecutionLogEntry
                          getStatusDotClass={getStatusDotClass}
                          getStatusIcon={getStatusIcon}
                          isExpanded={expandedLogs.has(subEntry.log.id)}
                          isFirst={subIdx === 0}
                          isLast={subIdx === subEntries.length - 1}
                          key={subEntry.log.id}
                          log={subEntry.log}
                          nested
                          onToggle={() => onToggleLog(subEntry.log.id)}
                        />
                      );
                    }
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    ) : null;

  return (
    <div>
      <ExecutionLogEntry
        getStatusDotClass={getStatusDotClass}
        getStatusIcon={getStatusIcon}
        isExpanded={expandedLogs.has(forEachLog.id)}
        isFirst={isFirst}
        isLast={isLast && collectLog === null}
        log={displayLog}
        middleContent={iterationsContent}
        nested={nested}
        onToggle={() => onToggleLog(forEachLog.id)}
      />

      {collectLog && (
        <ExecutionLogEntry
          getStatusDotClass={getStatusDotClass}
          getStatusIcon={getStatusIcon}
          isExpanded={expandedLogs.has(collectLog.id)}
          isFirst={false}
          isLast={isLast}
          log={collectLog}
          nested={nested}
          onToggle={() => onToggleLog(collectLog.id)}
        />
      )}
    </div>
  );
}
// Human-readable explanation for each run/step status, surfaced as a tooltip
// so a grey or non-success dot isn't ambiguous about why a step is in that state.
function getStatusLabel(status: string): string {
  switch (status) {
    case "success":
      return "Completed successfully";
    case "error":
      return "Failed - expand for the error";
    case "system_error":
      return "System error - a platform issue, expand for details";
    case "running":
      return "Running";
    case "cancelled":
      return "Cancelled before it finished";
    case "skipped":
      return "Skipped - expand for the reason";
    case "not_landed":
      return `Not landed - a bundle was not seen in its target blocks. ${NOT_LANDED_LATER}`;
    case "unconfirmed":
      return `Unconfirmed - ${UNCONFIRMED_TEXT}`;
    default:
      return "Pending - has not run yet";
  }
}

const UNCONFIRMED_TEXT = `a transaction was sent and ${NOT_MINED_YET_TEXT}`;

// A successful bundle step that did not land, or sent nothing: shown neutral.
const STEP_NOT_INCLUDED = "not_included";
const STEP_PUBLIC_PENDING = "public_pending";
const STEP_SKIPPED_IN_FLIGHT = "skipped_in_flight";
const STEP_WAITING = "waiting_not_before";

type StepDisplay = {
  status: string;
  title: string;
  chip?: { label: string; testId: string; error: boolean };
};

// The Runs panel's dot status and chip test id for each step outcome.
const OUTCOME_STEP_STYLE: Record<
  NodeOutcome,
  { status: string; testId: string }
> = {
  waiting: { status: STEP_WAITING, testId: "step-waiting" },
  "not-included": {
    status: STEP_NOT_INCLUDED,
    testId: "step-not-included",
  },
  "skipped-in-flight": {
    status: STEP_SKIPPED_IN_FLIGHT,
    testId: "step-skipped-in-flight",
  },
  "landed-late": { status: "success", testId: "step-landed-late" },
  "public-pending": {
    status: STEP_PUBLIC_PENDING,
    testId: "step-public-pending",
  },
  "landed-late-reverted": {
    status: "error",
    testId: "step-landed-late-reverted",
  },
};

/** How the Runs panel shows a step: its own status, or its bundle outcome in plain words. */
function stepDisplay(log: ExecutionLog): StepDisplay {
  if (!log.outcome) {
    return { status: log.status, title: getStatusLabel(log.status) };
  }
  const style = OUTCOME_STEP_STYLE[log.outcome];
  if (log.outcome === "waiting") {
    const label = waitingStepLabel(log.output);
    const title = waitingStepTitle(log.output);
    return {
      status: style.status,
      title,
      chip: { label, testId: style.testId, error: false },
    };
  }
  // Only a step that sent nothing that landed has later steps worth naming.
  const sentNothing =
    log.outcome === "not-included" || log.outcome === "skipped-in-flight";
  const later =
    sentNothing && log.laterStepRan ? "Later steps still ran." : undefined;
  return {
    status: style.status,
    title: outcomeTitle(log, log.outcome, later),
    chip: {
      label: STEP_OUTCOME_TEXT[log.outcome].label,
      testId: style.testId,
      error: log.outcome === "landed-late-reverted",
    },
  };
}

/** A step outcome's tooltip in the Runs panel, with the words its output and run add. */
function outcomeTitle(
  log: ExecutionLog,
  outcome: StepOutcome,
  later: string | undefined
): string {
  switch (outcome) {
    case "skipped-in-flight":
      return [skippedStepTitle(log.output), later].filter(Boolean).join(" ");
    case "public-pending":
      return `${STEP_OUTCOME_TEXT[outcome].label}: ${publicPendingSentence(log.output)}`;
    case "not-included":
      return stepOutcomeTitle(
        outcome,
        log.loopPassPaid
          ? LOOP_PASS_PAID_TEXT
          : (notIncludedReasonText(log.output) ?? log.settledReason),
        later
      );
    default:
      return stepOutcomeTitle(outcome, undefined, later);
  }
}

/** The plain reasons a not landed run's steps give, each once, with why a public fallback was not sent. */
function notLandedReasons(logs: readonly ExecutionLog[]): string[] {
  const reasons = logs
    .filter((log) => log.outcome === "not-included")
    .flatMap((log) =>
      log.loopPassPaid
        ? [loopPassPaidRunText(log.loopPassStep)]
        : [notIncludedReasonText(log.output), fallbackNotSentText(log.output)]
    )
    .filter((text): text is string => text !== undefined);
  return [...new Set(reasons)];
}

/** A late-reverted run's lines in its error box when a step's loop-back pass landed: as its Not included step says. */
function loopPassReasons(logs: readonly ExecutionLog[]): string[] {
  const lines = logs
    .filter((log) => log.loopPassPaid)
    .map((log) => loopPassPaidRunText(log.loopPassStep));
  return [...new Set(lines)];
}

/** A skipped run's note: behind a public copy, the step's own sentence naming it; else the stored reason. */
function skippedRunNote(error: string, logs: readonly ExecutionLog[]): string {
  const behindCopy = skippedBehindPublicCopy(
    logs
      .filter((log) => log.outcome === "skipped-in-flight")
      .map((log) => log.output)
  );
  return behindCopy === undefined
    ? shownRefusal(error)
    : skippedStepSentence(behindCopy, "the bundle step");
}

// A bundle skip's run note names later steps only when one of them ran.
function skippedStepNote(logs: readonly ExecutionLog[]): string {
  return logs.some(
    (log) => log.outcome === "skipped-in-flight" && log.laterStepRan
  )
    ? " Later steps still ran."
    : "";
}

// The run row's status already says Not landed; the reason follows it.
const NOT_LANDED_PREFIX = /^Not landed:\s*/;

// Component for rendering individual execution log entries
function ExecutionLogEntry({
  log,
  isExpanded,
  onToggle,
  getStatusIcon,
  getStatusDotClass,
  isFirst,
  isLast,
  nested = false,
  middleContent,
}: {
  log: ExecutionLog;
  isExpanded: boolean;
  onToggle: () => void;
  getStatusIcon: (status: string) => JSX.Element;
  getStatusDotClass: (status: string) => string;
  isFirst: boolean;
  isLast: boolean;
  /** In a loop. */
  nested?: boolean;
  middleContent?: React.ReactNode;
}) {
  const shown = stepDisplay(log);
  const stepDurationMs = log.duration ? parseDurationMs(log.duration) : null;
  const inset = STEP_INSET[nested ? "nested" : "top"];
  return (
    <div className="relative" key={log.id}>
      {/* Timeline connector */}
      {!isFirst && (
        <div className={cn("absolute top-0 h-1.5 w-px bg-border", inset.line)} />
      )}
      {!isLast && (
        <div
          className={cn("absolute top-6.5 bottom-0 w-px bg-border", inset.line)}
        />
      )}
      <button
        aria-expanded={isExpanded}
        className={cn(
          "group relative w-full py-2 text-left text-xs transition-colors hover:bg-muted/50",
          inset.text
        )}
        onClick={onToggle}
        type="button"
      >
        <span className="absolute top-2.25 left-0">
          <GroupArrow isOpen={isExpanded} />
        </span>
        <span
          className={cn(
            "absolute top-1.5 flex size-5 items-center justify-center rounded-full",
            inset.circle,
            getStatusDotClass(shown.status)
          )}
          title={shown.title}
        >
          {getStatusIcon(shown.status)}
        </span>
        <span className="flex items-start gap-2 tabular-nums">
          {/* Opened, the full name shows, touch screens included. */}
          <span
            className={cn(
              "min-w-0 flex-1 wrap-anywhere",
              !isExpanded && "line-clamp-2"
            )}
            title={log.nodeName || log.nodeType}
          >
            {log.nodeName || log.nodeType}
          </span>
          <span className="shrink-0 text-foreground/70">
            {clockTime(new Date(log.startedAt).getTime())}
          </span>
          <span
            className="min-w-12 shrink-0 text-right"
            title={
              stepDurationMs === null
                ? undefined
                : exactDuration(stepDurationMs)
            }
          >
            {stepDurationMs === null ? "" : shortDuration(stepDurationMs)}
          </span>
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 empty:hidden">
          {shown.chip && (
            <span
              className={cn(
                "shrink-0 rounded-full border px-2 py-0.5 font-medium text-xs",
                shown.chip.error
                  ? "border-destructive/60 bg-destructive/10 text-foreground"
                  : "border-muted-foreground/50 bg-muted text-foreground"
              )}
              data-testid={shown.chip.testId}
              title={shown.title}
            >
              {shown.chip.label}
            </span>
          )}
          <StepRpcEndpoint step={log} />
          {isSponsoredOutput(log.output) && (
            <span className="shrink-0 rounded-full border border-primary/20 bg-primary/10 px-2 py-0.5 font-medium text-primary text-xs">
              Gas sponsored
            </span>
          )}
        </span>
      </button>

        {isExpanded && (
          <div className="space-y-3 pt-1 pb-3">
            <div className={cn("space-y-3 empty:hidden", inset.text)}>
              {isTruncatedOutput(log.input) ? (
                <TruncatedDataNotice
                  bytes={log.input.originalSize}
                  title="Input"
                />
              ) : (
                log.input !== null &&
                log.input !== undefined && (
                  <CollapsibleSection copyData={log.input} title="Input">
                    <pre className="overflow-auto rounded-lg border bg-muted/50 p-3 font-mono text-xs leading-relaxed">
                      <JsonWithLinks data={log.input} />
                    </pre>
                  </CollapsibleSection>
                )
              )}
            </div>
            {middleContent}
            <div className={cn("space-y-3 empty:hidden", inset.text)}>
              <StepRpcEndpoints step={log} />
              {isTruncatedOutput(log.output) ? (
                <TruncatedDataNotice
                  bytes={log.output.originalSize}
                  title="Output"
                />
              ) : (
                log.output !== null &&
                log.output !== undefined && (
                  <OutputDisplay input={log.input} output={log.output} />
                )
              )}
              {log.error && (
                <CollapsibleSection
                  copyData={log.error}
                  defaultExpanded
                  isError
                  title="Error"
                >
                  <pre className="overflow-auto rounded-lg border border-red-500/20 bg-red-500/5 p-3 font-mono text-red-600 text-xs leading-relaxed">
                    {log.error}
                  </pre>
                </CollapsibleSection>
              )}
              {!(log.input || log.output || log.error || middleContent) && (
                <div className="rounded-lg border bg-muted/30 py-4 text-center text-muted-foreground text-xs">
                  No data recorded
                </div>
              )}
            </div>
          </div>
        )}
    </div>
  );
}

/** The settings page that fixes a refused run (refusalFixLink). */
function RefusalFixAnchor({
  link,
  organizationId,
}: {
  link: RefusalFixLink;
  organizationId: string;
}): JSX.Element {
  return (
    <a
      className="inline-flex items-center gap-1 font-medium underline underline-offset-2 hover:opacity-80"
      href={refusalFixHref(organizationId, link)}
      rel="noopener noreferrer"
      target="_blank"
    >
      {link.label}
      <ExternalLink className="h-3 w-3" />
    </a>
  );
}

export function WorkflowRuns({
  isActive = false,
  onRefreshRef,
  onStartRun,
}: WorkflowRunsProps) {
  const [currentWorkflowId] = useAtom(currentWorkflowIdAtom);
  const organizationId = authClient.useActiveOrganization().data?.id ?? null;
  const [selectedExecutionId, setSelectedExecutionId] = useAtom(
    selectedExecutionIdAtom
  );
  const [, setExecutionLogs] = useAtom(executionLogsAtom);
  const runsRefreshTrigger = useAtomValue(runsRefreshTriggerAtom);
  const setActiveTab = useSetAtom(propertiesPanelActiveTabAtom);
  const [nodes, setNodes] = useAtom(nodesAtom);
  const setSelectedNode = useSetAtom(selectedNodeAtom);
  const setSelectedEdge = useSetAtom(selectedEdgeAtom);
  const setFocusStartupPriority = useSetAtom(focusStartupPriorityAtom);
  const isWorkflowOwner = useAtomValue(isWorkflowOwnerAtom);
  const isDeleted = useAtomValue(workflowDeletedAtAtom) !== null;
  const { locked: planLacksLowLatency } = useFeatureLock(
    LOW_LATENCY_START_FEATURE_ID
  );
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // Open the History tab on the version a run executed, highlighting it there
  // (the History tab reads ?version=N and rings/expands/scrolls to it).
  const openRanVersion = useCallback(
    (version: number) => {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      params.set("tab", "history");
      params.set("version", String(version));
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
      setActiveTab("history");
    },
    [router, pathname, searchParams, setActiveTab]
  );
  const [runs, setRuns] = useState<ExecutionPage<WorkflowExecution>>(() =>
    emptyExecutionPage(currentWorkflowId)
  );
  const { executions, nextCursor, total } = runs;
  const nextPageCount = nextPageSize(total, executions.length, RUNS_PAGE_SIZE);

  // The workflow whose runs are on screen. Every fetch captures the id it was
  // made for and applies its result only while this still matches, so a slow
  // response for the previous workflow cannot land in the next one's list or
  // clear its loading state. Switching also starts from an empty page so
  // nothing of the previous workflow is retained under the new one.
  const shownWorkflowIdRef = useRef<string | null>(currentWorkflowId);
  useEffect(() => {
    shownWorkflowIdRef.current = currentWorkflowId;
    setRuns((loaded) =>
      loaded.workflowId === currentWorkflowId
        ? loaded
        : emptyExecutionPage(currentWorkflowId)
    );
  }, [currentWorkflowId]);
  const [logs, setLogs] = useState<Record<string, ExecutionLog[]>>({});
  const [expandedRuns, setExpandedRuns] = useState<Set<string>>(new Set());
  const [expandedLogs, setExpandedLogs] = useState<Set<string>>(new Set());
  // Startups the reader opened or closed, while their run is open.
  const [startupOpen, setStartupOpen] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  // Track which execution we've already auto-expanded to prevent loops
  const autoExpandedExecutionRef = useRef<string | null>(null);
  // The run selected now: logs that load after a click must reach the canvas.
  const selectedExecutionIdRef = useRef(selectedExecutionId);
  selectedExecutionIdRef.current = selectedExecutionId;

  // Track terminal executions that have had their final log refresh
  // The end status each open run's steps were last loaded at.
  const finalizedExecutionsRef = useRef<Map<string, string>>(new Map());

  const loadExecutions = useCallback(
    async (showLoading = true) => {
      const workflowId = currentWorkflowId;
      if (!workflowId) {
        setLoading(false);
        return;
      }
      const stillShown = () => shownWorkflowIdRef.current === workflowId;

      try {
        if (showLoading) {
          setLoading(true);
        }
        const page = {
          ...(await api.workflow.getExecutions(workflowId, {
            limit: RUNS_PAGE_SIZE,
          })),
          workflowId,
        };
        if (!stillShown()) {
          return;
        }
        // A full load (mount, workflow switch) replaces the list; a refresh
        // folds the first page in and keeps the older pages already loaded.
        setRuns((loaded) =>
          showLoading ? replacePage(loaded, page) : mergeFirstPage(loaded, page)
        );
      } catch (error) {
        console.error("Failed to load executions:", error);
        // A failed refresh keeps what is on screen; only a failed full load
        // has nothing to show.
        if (showLoading && stillShown()) {
          setRuns(emptyExecutionPage(workflowId));
        }
      } finally {
        if (showLoading && stillShown()) {
          setLoading(false);
        }
      }
    },
    [currentWorkflowId]
  );

  const loadMore = useCallback(async () => {
    const workflowId = currentWorkflowId;
    if (!(workflowId && nextCursor) || loadingMore) {
      return;
    }
    setLoadingMore(true);
    try {
      const page = {
        ...(await api.workflow.getExecutions(workflowId, {
          limit: RUNS_PAGE_SIZE,
          cursor: nextCursor,
        })),
        workflowId,
      };
      if (shownWorkflowIdRef.current === workflowId) {
        setRuns((loaded) => appendPage(loaded, page));
      }
    } catch (error) {
      console.error("Failed to load more executions:", error);
    } finally {
      setLoadingMore(false);
    }
  }, [currentWorkflowId, nextCursor, loadingMore]);

  // Expose refresh function via ref
  useEffect(() => {
    if (onRefreshRef) {
      onRefreshRef.current = () => loadExecutions(false);
    }
  }, [loadExecutions, onRefreshRef]);

  useEffect(() => {
    loadExecutions();
  }, [loadExecutions]);

  // Immediate refresh when toolbar signals a new execution started
  useEffect(() => {
    if (runsRefreshTrigger > 0) {
      loadExecutions(false);
    }
  }, [runsRefreshTrigger, loadExecutions]);

  // Clear expanded runs when workflow changes to prevent stale state
  useEffect(() => {
    setExpandedRuns(new Set());
    setExpandedLogs(new Set());
  }, []);

  // Helper function to map node IDs to labels
  const mapNodeLabels = useCallback(
    (
      logEntries: Array<{
        id: string;
        executionId: string;
        nodeId: string;
        nodeName: string;
        nodeType: string;
        status: NodeExecutionStatus;
        input: unknown;
        output: unknown;
        error: string | null;
        startedAt: Date;
        completedAt: Date | null;
        duration: string | null;
        iterationIndex?: number | null;
        forEachNodeId?: string | null;
        rpcOrigin?: RpcOrigin | null;
        rpcConfigId?: string | null;
        rpcConfigName?: string | null;
        rpcFailedOver?: boolean | null;
        rpcEndpoints?: RpcEndpointUsageView[];
      }>,
      run:
        | (NonNullable<Parameters<typeof nodeOutcomeOf>[1]> & {
            error?: string | null;
          })
        | undefined
    ): ExecutionLog[] => {
      const passesOf = stepPassesOf(logEntries);
      return logEntries.map((log) => {
        const outcome = nodeOutcomeOf(
          { ...log, passes: passesOf(log) },
          run
        );
        const started = new Date(log.startedAt).getTime();
        const settledReason =
          outcome === "not-included" && run
            ? settledPendingReason(log.output, run)
            : undefined;
        const loopPass =
          outcome === "not-included" ? loopPassEntryOf(log, run) : undefined;
        const loopPassStep = log.nodeName.trim()
          ? log.nodeName
          : loopPass?.nodeName;
        return {
          outcome,
          ...(settledReason && { settledReason }),
          ...(loopPass && { loopPassPaid: true }),
          ...(loopPass && loopPassStep && { loopPassStep }),
          // Another step, not a later iteration of this one.
          laterStepRan:
            outcome !== undefined &&
            logEntries.some(
              (other) =>
                other.nodeId !== log.nodeId &&
                new Date(other.startedAt).getTime() > started
            ),
          id: log.id,
          nodeId: log.nodeId,
          nodeName: log.nodeName,
          nodeType: log.nodeType,
          status: log.status,
          startedAt: new Date(log.startedAt),
          completedAt: log.completedAt ? new Date(log.completedAt) : null,
          duration: log.duration,
          input: log.input,
          output: log.output,
          error: log.error,
          iterationIndex: log.iterationIndex ?? null,
          forEachNodeId: log.forEachNodeId ?? null,
          rpcOrigin: log.rpcOrigin ?? null,
          rpcConfigId: log.rpcConfigId ?? null,
          rpcConfigName: log.rpcConfigName ?? null,
          rpcFailedOver: log.rpcFailedOver ?? null,
          rpcEndpoints: log.rpcEndpoints ?? [],
        };
      });
    },
    []
  );

  const loadExecutionLogs = useCallback(
    async (executionId: string) => {
      try {
        const data = await api.workflow.getExecutionLogs(executionId);
        const mappedLogs = mapNodeLabels(data.logs, data.execution);
        setLogs((prev) => ({
          ...prev,
          [executionId]: mappedLogs,
        }));

        // Update global execution logs atom if this is the selected execution
        if (executionId === selectedExecutionIdRef.current) {
          setExecutionLogs(createExecutionLogsMap(mappedLogs));
        }
      } catch (error) {
        console.error("Failed to load execution logs:", error);
        setLogs((prev) => ({ ...prev, [executionId]: [] }));
      }
    },
    [mapNodeLabels, setExecutionLogs]
  );

  // Rows of the list: back-to-back waiting runs share one (display only).
  const runEntries = useMemo(
    () => groupWaitingRuns(executions, total),
    [executions, total]
  );
  // An open waiting row shows its newest run's steps, also once a newer run joins.
  const requestedLogsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const entry of runEntries) {
      if (entry.kind !== "waiting" || !expandedRuns.has(entry.stateKey)) {
        continue;
      }
      const latestId = entry.runs[0].id;
      if (
        logs[latestId] === undefined &&
        !requestedLogsRef.current.has(latestId)
      ) {
        requestedLogsRef.current.add(latestId);
        loadExecutionLogs(latestId);
      }
    }
  }, [runEntries, expandedRuns, logs, loadExecutionLogs]);

  // Notify parent when a new execution starts and auto-expand it
  useEffect(() => {
    if (executions.length === 0) {
      return;
    }

    const latestExecution = executions[0];

    // Check if this is a new running execution that we haven't auto-expanded yet
    if (
      latestExecution.status === "running" &&
      latestExecution.id !== autoExpandedExecutionRef.current
    ) {
      // Mark this execution as auto-expanded
      autoExpandedExecutionRef.current = latestExecution.id;

      // Auto-select the new running execution
      setSelectedExecutionId(latestExecution.id);

      // Auto-expand the run
      setExpandedRuns((prev) => {
        const newExpanded = new Set(prev);
        newExpanded.add(latestExecution.id);
        return newExpanded;
      });

      // Load logs for the new execution
      loadExecutionLogs(latestExecution.id);

      // Notify parent
      if (onStartRun) {
        onStartRun(latestExecution.id);
      }
    }
  }, [executions, setSelectedExecutionId, loadExecutionLogs, onStartRun]);

  // Helper to refresh logs for a single execution
  const refreshExecutionLogs = useCallback(
    async (executionId: string) => {
      try {
        const logsData = await api.workflow.getExecutionLogs(executionId);
        const mappedLogs = mapNodeLabels(logsData.logs, logsData.execution);
        setLogs((prev) => ({
          ...prev,
          [executionId]: mappedLogs,
        }));

        // Update global execution logs atom if this is the selected execution
        if (executionId === selectedExecutionIdRef.current) {
          setExecutionLogs(createExecutionLogsMap(mappedLogs));
        }
      } catch (error) {
        console.error(`Failed to refresh logs for ${executionId}:`, error);
      }
    },
    [mapNodeLabels, setExecutionLogs]
  );

  // Poll for new executions when tab is active. Only the first page is
  // re-fetched: that is where runs start and change; older pages stay as
  // loaded. The poll is serial, so a slow response delays the next request
  // instead of stacking another one behind it.
  useEffect(() => {
    if (!(isActive && currentWorkflowId)) {
      return;
    }

    const workflowId = currentWorkflowId;
    let cancelled = false;
    const pollExecutions = async () => {
      try {
        const page = {
          ...(await api.workflow.getExecutions(workflowId, {
            limit: RUNS_PAGE_SIZE,
          })),
          workflowId,
        };
        if (cancelled) {
          return;
        }
        setRuns((loaded) => mergeFirstPage(loaded, page));

        // Refresh logs for expanded runs: always for running, once more for newly-terminal
        const terminalStatuses = new Set([
          "cancelled",
          "success",
          "error",
          "system_error",
          "skipped",
          "not_landed",
        ]);
        const executionMap = new Map(page.executions.map((e) => [e.id, e]));
        for (const executionId of expandedRuns) {
          const execution = executionMap.get(executionId);
          if (!execution) {
            continue;
          }
          const isTerminal = terminalStatuses.has(execution.status);
          if (
            runLogsDue(
              execution.status,
              isTerminal,
              finalizedExecutionsRef.current.get(executionId)
            )
          ) {
            // While running, and once per end status (cancel cleanup, a late landing).
            await refreshExecutionLogs(executionId);
            if (isTerminal) {
              finalizedExecutionsRef.current.set(executionId, execution.status);
            }
          }
        }
      } catch (error) {
        console.error("Failed to poll executions:", error);
      }
    };

    const stop = startSerialPoll(pollExecutions, RUNS_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      stop();
    };
  }, [isActive, currentWorkflowId, expandedRuns, refreshExecutionLogs]);

  const triggerNode = nodes.find((node) => node.data.type === "trigger");
  const triggerConfig = triggerNode?.data.config;
  const isLowLatencyOff =
    LOW_LATENCY_TRIGGER_TYPES.includes(String(triggerConfig?.triggerType)) &&
    readExecutionPriority(triggerConfig?.[EXECUTION_PRIORITY_FIELD]) ===
      "standard";

  /** The trigger's settings, with Startup Priority in focus. */
  const showStartupPriority = (): void => {
    if (!triggerNode) {
      return;
    }
    setNodes(
      nodes.map((node) => ({ ...node, selected: node.id === triggerNode.id }))
    );
    setSelectedEdge(null);
    setSelectedNode(triggerNode.id);
    setFocusStartupPriority(true);
    setActiveTab("properties");
  };

  const openStartup = (executionId: string): void => {
    setStartupOpen((current) => ({ ...current, [executionId]: true }));
    if (!expandedRuns.has(executionId)) {
      toggleRun(executionId);
    }
  };

  const toggleRun = async (executionId: string) => {
    const newExpanded = new Set(expandedRuns);
    if (newExpanded.has(executionId)) {
      newExpanded.delete(executionId);
      setStartupOpen(({ [executionId]: _closed, ...others }) => others);
    } else {
      newExpanded.add(executionId);
      // Load logs when expanding
      await loadExecutionLogs(executionId);
    }
    setExpandedRuns(newExpanded);
  };

  const selectRun = (executionId: string) => {
    // If already selected, deselect it
    if (selectedExecutionId === executionId) {
      setSelectedExecutionId(null);
      setExecutionLogs({});
      return;
    }

    // Select the run without toggling expansion
    setSelectedExecutionId(executionId);

    // Update global execution logs atom with logs for this execution
    const executionLogEntries = logs[executionId] || [];
    setExecutionLogs(createExecutionLogsMap(executionLogEntries));
  };

  const toggleWaitingGroup = (key: string) => {
    setExpandedRuns((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const toggleLog = (logId: string) => {
    const newExpanded = new Set(expandedLogs);
    if (newExpanded.has(logId)) {
      newExpanded.delete(logId);
    } else {
      newExpanded.add(logId);
    }
    setExpandedLogs(newExpanded);
  };

  const getStatusIcon = (status: string) => {
    switch (status) {
      case "success":
        return <Check className="h-3 w-3 text-white" />;
      case "error":
      case "system_error":
        return <X className="h-3 w-3 text-white" />;
      case "running":
        return <Loader2 className="h-3 w-3 animate-spin text-white" />;
      case "cancelled":
        return <Ban className="h-3 w-3 text-white" />;
      case "skipped":
        return <SkipForward className="h-3 w-3 text-white" />;
      case "not_landed":
      case STEP_NOT_INCLUDED:
        return <CircleOff className="h-3 w-3 text-white" />;
      case "unconfirmed":
      case STEP_PUBLIC_PENDING:
        return <Hourglass className="h-3 w-3 text-white" />;
      case STEP_SKIPPED_IN_FLIGHT:
        return <SkipForward className="h-3 w-3 text-white" />;
      case STEP_WAITING:
        return <Clock className="h-3 w-3 text-white" />;
      default:
        return <Clock className="h-3 w-3 text-white" />;
    }
  };

  const getStatusDotClass = (status: string) => {
    switch (status) {
      case "success":
        return "bg-green-600";
      case "error":
        return "bg-red-600";
      case "system_error":
        return "bg-amber-600";
      case "running":
        return "bg-blue-600";
      case "cancelled":
        return "bg-orange-500";
      // Neutral: sent nothing (refused or skipped) or not included, not a failure.
      case "skipped":
      case "unconfirmed":
      case STEP_NOT_INCLUDED:
      case STEP_SKIPPED_IN_FLIGHT:
      case STEP_WAITING:
      case STEP_PUBLIC_PENDING:
        return "bg-muted-foreground";
      // One shade darker than the swatch, like the other dots: the white icon needs 3:1.
      case "not_landed":
        return "bg-teal-600";
      default:
        return "bg-muted-foreground";
    }
  };

  const sortedLogsOf = (executionId: string): ExecutionLog[] =>
    [...(logs[executionId] ?? [])].sort(
      (a, b) =>
        new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()
    );

  const renderSteps = (executionLogs: ExecutionLog[]) => {
    const lookup = buildChildLogsLookup(executionLogs);
    const grouped = groupLogsByIteration(executionLogs, lookup);
    return (
      <div>
        {grouped.map((entry, entryIndex, entries) => {
          if (entry.type === FOR_EACH_GROUP_TYPE) {
            return (
              <ForEachLogGroup
                collectLog={entry.collectLog}
                expandedLogs={expandedLogs}
                forEachLog={entry.forEachLog}
                getStatusDotClass={getStatusDotClass}
                getStatusIcon={getStatusIcon}
                isFirst={entryIndex === 0}
                isLast={entryIndex === entries.length - 1}
                iterations={entry.iterations}
                key={entry.forEachLog.id}
                lookup={lookup}
                onToggleLog={toggleLog}
              />
            );
          }
          return (
            <ExecutionLogEntry
              getStatusDotClass={getStatusDotClass}
              getStatusIcon={getStatusIcon}
              isExpanded={expandedLogs.has(entry.log.id)}
              isFirst={entryIndex === 0}
              isLast={entryIndex === entries.length - 1}
              key={entry.log.id}
              log={entry.log}
              onToggle={() => toggleLog(entry.log.id)}
            />
          );
        })}
      </div>
    );
  };

  // One row for back-to-back runs that waited for the same Not before.
  const renderWaitingGroup = (group: WaitingGroup<WorkflowExecution>) => {
    const latest = group.runs[0];
    const isExpanded = expandedRuns.has(group.stateKey);
    const textOptions = { now: new Date() };
    const latestLogs = sortedLogsOf(latest.id);
    return (
      <div
        className="overflow-hidden rounded-lg border bg-card transition-all"
        data-testid="waiting-run-group"
        key={`waiting-${group.stateKey}`}
      >
        <div className="flex w-full items-center gap-3 p-4">
          <button
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "Collapse" : "Expand"} waiting runs`}
            className="flex size-5 shrink-0 items-center justify-center rounded-full border-0 transition-colors hover:bg-muted"
            onClick={() => toggleWaitingGroup(group.stateKey)}
            type="button"
          >
            <div
              className="flex size-5 items-center justify-center rounded-full border-0 bg-muted-foreground"
              title="Skipped, waiting for Not before"
            >
              <Clock className="h-3 w-3 text-white" />
            </div>
          </button>
          <button
            aria-expanded={isExpanded}
            className="min-w-0 flex-1 overflow-hidden text-left transition-colors hover:opacity-80"
            data-testid="waiting-run-row"
            onClick={() => {
              selectRun(latest.id);
              toggleWaitingGroup(group.stateKey);
            }}
            title={waitingRowTitle(group, textOptions)}
            type="button"
          >
            <div className="mb-1 flex min-w-0 items-center gap-2">
              {/* The chip gives way first; the name is cut only when it alone is too wide. */}
              <span className="min-w-0 truncate font-semibold text-sm">
                Run #{group.oldestNumber}
              </span>
              <span
                className="min-w-0 shrink-100 truncate rounded-full border border-muted-foreground/50 bg-muted px-2 py-0.5 font-medium text-foreground text-xs"
                data-testid="waiting-run-count"
              >
                {waitingChipText(group)}
              </span>
            </div>
            <div
              className="truncate font-mono text-muted-foreground text-xs"
              data-testid="waiting-run-line"
            >
              {waitingRowLine(group, textOptions)}
            </div>
          </button>
          {latest.ranVersion !== null && (
            <VersionPill onOpen={openRanVersion} version={latest.ranVersion} />
          )}
          <button
            aria-expanded={isExpanded}
            aria-label={isExpanded ? "Collapse" : "Expand"}
            className="flex shrink-0 items-center justify-center rounded p-1 transition-colors hover:bg-muted"
            data-testid="waiting-run-chevron"
            onClick={() => toggleWaitingGroup(group.stateKey)}
            type="button"
          >
            {isExpanded ? (
              <ChevronDown className="h-4 w-4 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-4 w-4 text-muted-foreground" />
            )}
          </button>
        </div>
        {isExpanded && (
          <div className="border-t bg-muted/20">
            <div className={cn("p-4", latestLogs.length > 0 && "pb-0")}>
              <Alert>
                <Clock />
                <AlertDescription
                  className="flex flex-col items-start gap-1.5"
                  data-testid="waiting-run-details"
                >
                  {waitingDetails(group, textOptions).map((line) => (
                    <span key={line}>{line}</span>
                  ))}
                </AlertDescription>
              </Alert>
            </div>
            {latestLogs.length > 0 && (
              <>
                <div className="px-4 pt-4 font-mono text-muted-foreground text-xs">
                  {WAITING_STEPS_HEADING}
                </div>
                <div className="px-4 pb-4">{renderSteps(latestLogs)}</div>
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  const isReady = !loading;

  if (loading) {
    return (
      <div data-ready={String(isReady)} data-testid="workflow-runs" className="flex items-center justify-center py-12">
        <Spinner />
      </div>
    );
  }

  if (executions.length === 0) {
    return (
      <div data-ready={String(isReady)} data-testid="workflow-runs" className="flex flex-col items-center justify-center py-16">
        <div className="mb-3 rounded-lg border border-dashed p-4">
          <Play className="h-6 w-6 text-muted-foreground" />
        </div>
        <div className="font-medium text-foreground text-sm">No runs yet</div>
        <div className="mt-1 text-muted-foreground text-xs">
          Execute your workflow to see runs here
        </div>
      </div>
    );
  }

  return (
    <div data-ready={String(isReady)} data-testid="workflow-runs" className="space-y-3">
      {runEntries.map((entry) => {
        if (entry.kind === "waiting") {
          return renderWaitingGroup(entry);
        }
        const { run: execution, number } = entry;
        const isExpanded = expandedRuns.has(execution.id);
        const executionLogs = (logs[execution.id] || []).sort((a, b) => {
          // Sort by startedAt to ensure first to last order
          return (
            new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()
          );
        });
        const runErrorMessage = getCustomerRunErrorMessage(execution);
        // When a step already failed, its own error is shown on that step, so
        // the run-level banner would just duplicate it. Only surface the
        // run-level error when no step carries it (phantom / infra failures).
        const hasFailedStep = executionLogs.some(
          (log) => log.status === "error"
        );
        const showRunError = Boolean(runErrorMessage) && !hasFailedStep;
        const runErrorReasons =
          execution.status === "error" ? loopPassReasons(executionLogs) : [];
        // A late revert is its own event, not the failed step's: its message shows with its loop-back line.
        const showRunMessage =
          showRunError ||
          (Boolean(runErrorMessage) && runErrorReasons.length > 0);
        const showRunErrorBox = showRunMessage || runErrorReasons.length > 0;
        // Skipped or not landed: say why, and how often a refused row counted it.
        let shownReason: string | null = null;
        const stepReasons =
          execution.status === "not_landed"
            ? notLandedReasons(executionLogs)
            : [];
        if (execution.status === "skipped" && execution.error) {
          shownReason = `${skippedRunNote(execution.error, executionLogs)}${skippedStepNote(executionLogs)}`;
        } else if (execution.status === "not_landed" && execution.error) {
          shownReason = execution.error.replace(NOT_LANDED_PREFIX, "");
          // The reasons follow below, so the pointer to the step is not needed.
          if (stepReasons.length > 0) {
            shownReason = shownReason.replace(NOT_LANDED_STEP_POINTER, ".");
          }
        } else if (execution.status === "unconfirmed") {
          shownReason = unconfirmedRunNote(
            executionLogs.map((log) => log.output)
          );
        }
        const skippedReason = shownReason
          ? `${shownReason.charAt(0).toUpperCase()}${shownReason.slice(1)}`
          : null;
        // A refusal's fix page, as in the alerts; none when the workflow cannot run.
        const refused =
          execution.errorCategory === "billing" ||
          (execution.status === "skipped" && execution.errorCategory !== null);
        const fix =
          refused && organizationId ? refusalFixLink(execution.error) : null;
        const refusedLine = refusalSummary(execution);
        const showSkipped = Boolean(skippedReason || refusedLine);
        // From the runs list, so a closed run has it too.
        const stepCount = runCardStepCount(
          execution.stepCount,
          isExpanded,
          executionLogs
        );
        const status = shownRunStatus(execution);
        const latency = latencyOf(execution);
        const hasNotice = showRunErrorBox || showSkipped;
        let steps: React.ReactNode = null;
        // Steps can load a moment before the list knows that the run started.
        if (executionLogs.length > 0 && status !== "pending") {
          steps = renderSteps(executionLogs);
        } else if (
          // A notice explains a run without steps, unless it did start.
          (!hasNotice || execution.startState === "started") &&
          status !== "pending" &&
          status !== "running" &&
          execution.startState !== "never_started"
        ) {
          steps = (
            <div className="py-4 text-center text-foreground/70 text-xs">
              No steps recorded
            </div>
          );
        }

        return (
          <div
            className="overflow-hidden rounded-lg border bg-card transition-all"
            key={execution.id}
          >
            <RunCardHeader
              isExpanded={isExpanded}
              latency={latency}
              latencySentence={startupSentence(execution, planLacksLowLatency)}
              line={runLineOf(execution, stepCount)}
              onOpenStartup={() => openStartup(execution.id)}
              onOpenVersion={openRanVersion}
              onSelect={() => {
                selectRun(execution.id);
                toggleRun(execution.id);
              }}
              onToggle={() => toggleRun(execution.id)}
              ranVersion={execution.ranVersion}
              runNumber={number}
              status={status}
              statusDotClass={getStatusDotClass(status)}
              statusIcon={getStatusIcon(status)}
              statusTitle={getStatusLabel(status)}
            />

            {isExpanded && (
              <div className="space-y-3 border-t bg-muted/20 p-4">
                <RunCause run={execution} triggerConfig={triggerConfig} />
                {showRunErrorBox && (
                  <div>
                    <Alert
                      className="border-destructive/30 bg-destructive/10"
                      data-testid="run-error"
                      variant="destructive"
                    >
                      <TriangleAlert />
                      <AlertDescription className="flex flex-col items-start gap-1.5">
                        {showRunMessage && (
                          // A transaction hash has no break points of its own.
                          <span className="min-w-0 max-w-full wrap-anywhere">
                            {runErrorMessage}
                          </span>
                        )}
                        {runErrorReasons.map((reason) => (
                          <span
                            className="min-w-0 max-w-full wrap-anywhere"
                            data-testid="run-outcome-step-reason"
                            key={reason}
                          >
                            {reason}
                          </span>
                        ))}
                        {showRunError && fix && organizationId && (
                          <RefusalFixAnchor
                            link={fix}
                            organizationId={organizationId}
                          />
                        )}
                      </AlertDescription>
                    </Alert>
                  </div>
                )}
                {showSkipped && (
                  <div>
                    <Alert>
                      {execution.status === "not_landed" && <CircleOff />}
                      {execution.status === "unconfirmed" && <Hourglass />}
                      {execution.status !== "not_landed" &&
                        execution.status !== "unconfirmed" && <SkipForward />}
                      <AlertDescription className="flex flex-col items-start gap-1.5">
                        {skippedReason && (
                          // A transaction hash has no break points of its own.
                          <span
                            className="min-w-0 max-w-full wrap-anywhere"
                            data-testid="run-outcome-reason"
                          >
                            {skippedReason}
                          </span>
                        )}
                        {stepReasons.map((reason) => (
                          <span
                            className="min-w-0 max-w-full wrap-anywhere"
                            data-testid="run-outcome-step-reason"
                            key={reason}
                          >
                            {reason}
                          </span>
                        ))}
                        {refusedLine && (
                          <span data-testid="run-refusal-count">
                            {refusedLine}.
                          </span>
                        )}
                        {fix && organizationId && (
                          <RefusalFixAnchor
                            link={fix}
                            organizationId={organizationId}
                          />
                        )}
                      </AlertDescription>
                    </Alert>
                  </div>
                )}
                <OpenedRunTimes
                  canEdit={isWorkflowOwner && !isDeleted}
                  isOffToday={isLowLatencyOff}
                  onStartupOpenChange={(open) =>
                    setStartupOpen((current) => ({
                      ...current,
                      [execution.id]: open,
                    }))
                  }
                  onTurnOn={showStartupPriority}
                  run={execution}
                  startupOpen={startupOpen[execution.id]}
                  steps={steps}
                  stoppedBarClass={getStatusDotClass(status)}
                />
              </div>
            )}
          </div>
        );
      })}
      {nextCursor !== null && nextPageCount > 0 && (
        <Button
          className="w-full"
          disabled={loadingMore}
          onClick={loadMore}
          size="sm"
          type="button"
          variant="outline"
        >
          {loadingMore ? <Spinner /> : `Load ${nextPageCount} more`}
        </Button>
      )}
    </div>
  );
}
