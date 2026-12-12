"use client";

import { useAtomValue, useSetAtom } from "jotai";
import { selectAtom } from "jotai/utils";
import { Gem, HelpCircle, Plus, Settings } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { FeatureUpgradeDialog } from "@/components/billing/feature-upgrade-dialog";
import { ConfigureConnectionOverlay } from "@/components/overlays/add-connection-overlay";
import { useOverlay } from "@/components/overlays/overlay-provider";
import { Button } from "@/components/ui/button";
import { FailOnErrorSwitchField } from "@/components/workflow/config/fail-on-error-switch-field";
import { Input } from "@/components/ui/input";
import { IntegrationIcon } from "@/components/ui/integration-icon";
import { IntegrationSelector } from "@/components/ui/integration-selector";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TemplateBadgeInput } from "@/components/ui/template-badge-input";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { TemplateCodeEditor } from "@/components/workflow/config/template-code-editor";
import { actionConnectionMode } from "@/lib/integration-helpers";
import { parseSchemaFields } from "@/lib/schema-fields";
import { ConditionQueryBuilder } from "@/components/workflow/condition-query-builder";
import type { ConditionGroup } from "@/lib/workflow/nodes/condition/builder-types";
import {
  DEFAULT_HTTP_METHOD,
  HTTP_METHODS,
  MAX_RETRY_ATTEMPTS,
  MAX_RETRY_DELAY_SECONDS,
} from "@/lib/workflow/nodes/http-request/constants";
import {
  countRegexRules,
  createEmptyGroup,
  editorConditionState,
  visualConditionToExpression,
} from "@/lib/workflow/nodes/condition/builder-utils";
import {
  resolveCondition,
  resolveConditionExpression,
} from "@/lib/workflow/nodes/condition/resolver";
import {
  conditionUsesRegex,
  limitMessage,
  mostIn,
  validateConditionExpressionUI,
  visualConditionLimitError,
  workflowConditions,
  workflowRegexIssue,
  workflowRegexLimit,
} from "@/lib/workflow/nodes/condition/validator";
import { useDebounce } from "@/lib/hooks/use-debounce";
import { stateValueToEditorText } from "@/lib/workflow/nodes/workflow-state/utils";
import { useFeatures } from "@/hooks/use-features";
import type { FeatureDefinition } from "@/lib/features";
import { resolveActionFeature } from "@/lib/features";
import {
  integrationsAtom,
  integrationsVersionAtom,
} from "@/lib/integrations-store";
import { SYSTEM_ACTION_INTEGRATIONS } from "@/lib/integrations/system";
import type { IntegrationType } from "@/lib/types/integration";
import {
  ARRAY_SOURCE_RE,
  extractObjectPaths,
  resolveArraySourceElement,
  traverseDotPath,
} from "@/lib/workflow/nodes/for-each/utils";
import { editorConfigValue } from "@/lib/workflow/editor/config-update";
import {
  executionLogsAtom,
  lastExecutionLogsAtom,
  nodesAtom,
  type WorkflowNode,
} from "@/lib/workflow/store";
import {
  actionTakesSafeSender,
  actionTakesWeb3Connection,
  fixedSenderNote,
  signsWithWorkflowWallet,
  workflowWalletUse,
} from "@/lib/workflow/web3-connection";
import {
  findActionById,
  getActionsByCategory,
  getAllIntegrations,
  getIntegration,
} from "@/plugins/registry";
import { ActionConfigRenderer } from "./action-config-renderer";
import { SchemaBuilder } from "./schema-builder";
import { Web3ConnectionSelect } from "./web3-connection-select";
import { WorkflowWalletField } from "./workflow-wallet-field";

const DIGITS_ONLY = /[^0-9]/g;

type ConfigValue = string | boolean | Record<string, unknown> | undefined;

// Condition rules and the text they write.
type WrittenRules = { group: ConditionGroup; written: string };

type ActionConfigProps = {
  config: Record<string, unknown>;
  onUpdateConfig: (key: string, value: ConfigValue) => void;
  disabled: boolean;
  isOwner?: boolean;
  nodeId?: string;
};

// Database Query fields component
function DatabaseQueryFields({
  config,
  onUpdateConfig,
  disabled,
}: {
  config: Record<string, unknown>;
  onUpdateConfig: (key: string, value: string) => void;
  disabled: boolean;
}) {
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor="dbQuery">SQL Query</Label>
        <TemplateCodeEditor
          disabled={disabled}
          editorOptions={{
            minimap: { enabled: false },
            lineNumbers: "on",
            scrollBeyondLastLine: false,
            fontSize: 12,
            wordBasedSuggestions: "off",
            quickSuggestions: false,
            wordWrap: "off",
          }}
          height="150px"
          label="SQL Query"
          language="sql"
          onChange={(v) => onUpdateConfig("dbQuery", v)}
          value={(config?.dbQuery as string) || ""}
        />
        <p className="text-muted-foreground text-xs">
          The selected database connection above will be used to execute this
          query. Use @ to insert values from previous nodes.
        </p>
      </div>
      <div className="space-y-2">
        <Label>Schema (Optional)</Label>
        <SchemaBuilder
          disabled={disabled}
          onChange={(schema) =>
            onUpdateConfig("dbSchema", JSON.stringify(schema))
          }
          schema={parseSchemaFields(config?.dbSchema)}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="connectTimeout">Connection timeout (seconds)</Label>
        <Input
          disabled={disabled}
          id="connectTimeout"
          max={60}
          min={1}
          onChange={(e) => {
            const raw = e.target.value.replace(/[^0-9]/g, "");
            onUpdateConfig("connectTimeout", raw);
          }}
          placeholder="30"
          type="number"
          value={(config?.connectTimeout as string) || ""}
        />
        <p className="text-muted-foreground text-xs">
          How long to wait to connect. Default 30 seconds, max 60. Raise this
          for serverless databases that scale to zero and need time to wake.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="retries">Connection retries</Label>
        <Input
          disabled={disabled}
          id="retries"
          max={3}
          min={0}
          onChange={(e) => {
            const raw = e.target.value.replace(/[^0-9]/g, "");
            onUpdateConfig("retries", raw);
          }}
          placeholder="1"
          type="number"
          value={(config?.retries as string) || ""}
        />
        <p className="text-muted-foreground text-xs">
          Retries only when the database is unreachable at connect time (safe
          for cold starts). It never re-runs a query that already started.
          Default 1, max 3.
        </p>
      </div>
    </>
  );
}

// HTTP Request fields component
function HttpRequestFields({
  config,
  onUpdateConfig,
  disabled,
}: {
  config: Record<string, unknown>;
  onUpdateConfig: (key: string, value: ConfigValue) => void;
  disabled: boolean;
}) {
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor="httpMethod">HTTP Method</Label>
        <Select
          disabled={disabled}
          onValueChange={(value) => onUpdateConfig("httpMethod", value)}
          value={(config?.httpMethod as string) || DEFAULT_HTTP_METHOD}
        >
          <SelectTrigger className="w-full" id="httpMethod">
            <SelectValue placeholder="Select method" />
          </SelectTrigger>
          <SelectContent>
            {HTTP_METHODS.map((method) => (
              <SelectItem key={method} value={method}>
                {method}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <Label htmlFor="endpoint">URL</Label>
        <TemplateBadgeInput
          disabled={disabled}
          id="endpoint"
          onChange={(value) => onUpdateConfig("endpoint", value)}
          placeholder="https://api.example.com/endpoint or {{NodeName.url}}"
          value={(config?.endpoint as string) || ""}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="httpHeaders">Headers (JSON)</Label>
        <TemplateCodeEditor
          disabled={disabled}
          height="100px"
          label="Headers (JSON)"
          language="json"
          onChange={(value) => onUpdateConfig("httpHeaders", value || "{}")}
          value={(config?.httpHeaders as string) || "{}"}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="httpBody">Body (JSON)</Label>
        <TemplateCodeEditor
          disabled={config?.httpMethod === "GET" || disabled}
          height="120px"
          label="Body (JSON)"
          language="json"
          onChange={(value) => onUpdateConfig("httpBody", value || "{}")}
          value={(config?.httpBody as string) || "{}"}
        />
        {config?.httpMethod === "GET" && (
          <p className="text-muted-foreground text-xs">
            Body is disabled for GET requests
          </p>
        )}
      </div>
      <div className="space-y-2">
        <Label htmlFor="timeout">Timeout (seconds)</Label>
        <Input
          disabled={disabled}
          id="timeout"
          max={30}
          min={1}
          onChange={(e) => {
            const raw = e.target.value.replace(/[^0-9]/g, "");
            onUpdateConfig("timeout", raw);
          }}
          placeholder="5"
          type="number"
          value={(config?.timeout as string) || ""}
        />
        <p className="text-muted-foreground text-xs">
          How long to wait for a response. Default 5 seconds, max 30.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="retryAttempts">Retry attempts</Label>
        <Input
          disabled={disabled}
          id="retryAttempts"
          max={MAX_RETRY_ATTEMPTS}
          min={0}
          onChange={(e) => {
            const raw = e.target.value.replace(DIGITS_ONLY, "");
            onUpdateConfig("retryAttempts", raw);
          }}
          placeholder="0"
          type="number"
          value={(config?.retryAttempts as string) || ""}
        />
        <p className="text-muted-foreground text-xs">
          Extra attempts after the first, for connection errors, timeouts and
          retryable statuses (408, 425, 429, 5xx). Default 0, max{" "}
          {MAX_RETRY_ATTEMPTS}.
        </p>
      </div>
      {Number(config?.retryAttempts ?? 0) > 0 && (
        <div className="space-y-2">
          <Label htmlFor="retryDelay">Retry delay (seconds)</Label>
          <Input
            disabled={disabled}
            id="retryDelay"
            max={MAX_RETRY_DELAY_SECONDS}
            min={0}
            onChange={(e) => {
              const raw = e.target.value.replace(DIGITS_ONLY, "");
              onUpdateConfig("retryDelay", raw);
            }}
            placeholder="1"
            type="number"
            value={(config?.retryDelay as string) || ""}
          />
          <p className="text-muted-foreground text-xs">
            Backs off linearly: attempt N waits this many seconds times N.
            Default 1, max {MAX_RETRY_DELAY_SECONDS}.
          </p>
        </div>
      )}
      <FailOnErrorSwitchField
        description="When off, a non-2xx response or timeout passes a soft error to the next node instead of failing the run."
        disabled={disabled}
        id="failOnError"
        label="Fail workflow on error"
        onChange={(next) => onUpdateConfig("failOnError", next)}
        resetOnly={false}
        value={config?.failOnError}
      />
    </>
  );
}

type NodeSlice = Pick<WorkflowNode, "id" | "type" | "data">;

// Nodes without positions: unchanged while nodes are dragged.
const nodeSlicesAtom = selectAtom(
  nodesAtom,
  (nodes): NodeSlice[] =>
    nodes.map(({ id, type, data }) => ({ id, type, data })),
  (a, b) =>
    a.length === b.length &&
    a.every(
      (node, i) =>
        node.id === b[i].id &&
        node.type === b[i].type &&
        node.data === b[i].data
    )
);

// Condition fields component with visual builder + expression mode toggle
export function ConditionFields({
  config,
  onUpdateConfig,
  disabled,
  nodeId,
}: {
  config: Record<string, unknown>;
  onUpdateConfig: (key: string, value: ConfigValue) => void;
  disabled: boolean;
  nodeId?: string;
}): React.ReactElement {
  const conditionValue = resolveConditionExpression(config ?? {}) ?? "";
  const existingConditionConfig = config?.conditionConfig as
    | { group: ConditionGroup }
    | undefined;
  // Saved rules count when they write the text that runs. Unfinished rules
  // write "true", which runs nothing; they count only if no text runs either,
  // so a rule being filled in stays in the builder.
  const saved = useMemo((): WrittenRules | undefined => {
    const group = existingConditionConfig?.group;
    if (!group) {
      return;
    }
    const written = visualConditionToExpression(group);
    const matches =
      written === conditionValue || (written === "true" && !conditionValue);
    return matches ? { group, written } : undefined;
  }, [existingConditionConfig, conditionValue]);
  const savedGroup = saved?.group;

  // Rules for the condition text, when they rebuild it exactly, and the mode
  // to open in (editorConditionState).
  const { parsedGroup, initialMode } = useMemo(
    () => editorConditionState(conditionValue, existingConditionConfig?.group),
    [conditionValue, existingConditionConfig]
  );

  const [mode, setMode] = useState<"visual" | "expression">(initialMode);

  // Save parsed rules with the workflow while the rules are what is shown;
  // typing in Expression mode must not save rules for a half-typed text.
  const persistedForExpression = useRef<string | null>(null);
  useEffect(() => {
    if (
      mode === "visual" &&
      !disabled &&
      parsedGroup &&
      persistedForExpression.current !== conditionValue
    ) {
      onUpdateConfig("conditionConfig", { group: parsedGroup });
      persistedForExpression.current = conditionValue;
    }
  }, [mode, parsedGroup, conditionValue, onUpdateConfig]);

  const [validationError, setValidationError] = useState<string | null>(null);

  // Debounced validation for expression mode
  useEffect(() => {
    if (mode !== "expression" || !conditionValue.trim()) {
      setValidationError(null);
      return;
    }

    const timeoutId = setTimeout(() => {
      const result = validateConditionExpressionUI(conditionValue);
      setValidationError(result.valid ? null : result.error);
    }, 400);

    return () => clearTimeout(timeoutId);
  }, [conditionValue, mode]);

  const handleVisualChange = (group: ConditionGroup): void => {
    const expression = visualConditionToExpression(group);
    onUpdateConfig("conditionConfig", { group });
    onUpdateConfig("condition", expression);
  };

  // Switching modes keeps the saved rules; editing the text clears them, since
  // the text then runs. They come back if the text returns to what they write.
  const rulesBeforeEdit = useRef<WrittenRules | undefined>(undefined);
  const handleExpressionChange = (value: string): void => {
    // Unfinished rules write "true" and run nothing: never kept or restored.
    const finished = saved && saved.written !== "true" ? saved : undefined;
    const rules = finished ?? rulesBeforeEdit.current;
    if (rules && rules.written === value) {
      if (!finished) {
        onUpdateConfig("conditionConfig", { group: rules.group });
      }
      onUpdateConfig("condition", value);
      return;
    }
    if (existingConditionConfig) {
      if (finished) {
        rulesBeforeEdit.current = finished;
      }
      onUpdateConfig("conditionConfig", undefined);
    }
    onUpdateConfig("condition", value);
  };

  const emptyGroup = useMemo(() => createEmptyGroup(), []);
  const shownGroup = savedGroup ?? parsedGroup ?? undefined;
  const currentGroup = shownGroup ?? emptyGroup;
  // Text with no rules that write it: the builder starts empty.
  const shownAsRules = shownGroup !== undefined;

  // Save checks compile patterns, so they wait for a pause in typing.
  const checkedValue = useDebounce(conditionValue, 400);
  const checkedNodes = useDebounce(useAtomValue(nodeSlicesAtom), 400);
  // A disabled Condition never runs, so it never stops a save.
  const enabled =
    checkedNodes.find((node) => node.id === nodeId)?.data?.enabled !== false;

  // This Condition's own problem that refuses a save, other than the cap.
  const ownSaveError = useMemo(() => {
    if (!enabled) {
      return;
    }
    const fromRules = resolveCondition(config)?.fromRules ?? false;
    const issue = workflowRegexIssue([
      { index: 0, condition: checkedValue, fromRules },
    ]);
    return issue?.kind === "condition" ? issue.message : undefined;
  }, [checkedValue, config, enabled]);

  // The workflow's regex Conditions together, shown on each one.
  const workflowLimitError = useMemo(() => {
    if (!enabled || !conditionUsesRegex(checkedValue)) {
      return;
    }
    const limit = workflowRegexLimit(workflowConditions(checkedNodes));
    if (!limit) {
      return;
    }
    const largest = checkedNodes[limit.index];
    const where =
      largest?.id === nodeId
        ? "This Condition has the most"
        : mostIn(largest?.data?.label);
    return `${limitMessage(limit, where)}.`;
  }, [checkedNodes, checkedValue, enabled, nodeId]);

  // Limits the rules can reach that would fail every run.
  const visualLimitError = useMemo(
    () =>
      mode === "visual"
        ? visualConditionLimitError(
            conditionValue,
            countRegexRules(currentGroup)
          )
        : undefined,
    [mode, conditionValue, currentGroup]
  );
  const firstError =
    (mode === "visual" ? visualLimitError : undefined) ?? ownSaveError;
  const savingBlocked = enabled && Boolean(firstError ?? workflowLimitError);
  const blockingErrors = (
    <>
      {firstError && <p className="text-destructive text-xs">{firstError}</p>}
      {workflowLimitError && (
        <p className="text-destructive text-xs">{workflowLimitError}</p>
      )}
    </>
  );
  const wontSave = savingBlocked && (
    <p className="text-muted-foreground text-xs">
      Changes to this workflow won't save until this is fixed.
    </p>
  );

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <Label>Condition</Label>
        <div className="flex gap-1 rounded-md border p-0.5">
          <button
            className={`rounded px-2 py-0.5 text-xs transition-colors ${
              mode === "visual"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
            disabled={disabled}
            onClick={() => setMode("visual")}
            type="button"
          >
            Visual
          </button>
          <button
            className={`rounded px-2 py-0.5 text-xs transition-colors ${
              mode === "expression"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
            disabled={disabled}
            onClick={() => setMode("expression")}
            type="button"
          >
            Expression
          </button>
        </div>
      </div>

      {/* Mounted in both modes, so switching to Visual announces it. */}
      <div aria-live="polite">
        {mode === "visual" && !shownAsRules && conditionValue.trim() && (
          <p className="text-muted-foreground text-xs">
            This expression can't be shown as rules. Any change below replaces
            it. To keep it, edit it in Expression mode.
          </p>
        )}
      </div>

      {mode === "visual" ? (
        <div className="space-y-3">
          <ConditionQueryBuilder
            disabled={disabled}
            group={currentGroup}
            onChange={handleVisualChange}
          />
          {/* Always mounted, so screen readers announce it once. */}
          <div aria-live="polite">
            {blockingErrors}
            {wontSave}
          </div>
          {conditionValue.trim() && (
            <div className="space-y-1">
              <Label className="text-muted-foreground text-xs">
                {shownAsRules ? "Generated expression" : "Current expression"}
              </Label>
              <pre className="bg-muted rounded-md p-2 text-xs break-all whitespace-pre-wrap">
                {conditionValue}
              </pre>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <TemplateBadgeInput
            disabled={disabled}
            id="condition"
            onChange={handleExpressionChange}
            placeholder="e.g., 5 > 3, status === 200, {{PreviousNode.value}} > 100"
            value={conditionValue}
          />
          {/* Always mounted, so screen readers announce an error once. */}
          <div aria-live="polite">
            {blockingErrors}
            {validationError && validationError !== ownSaveError && (
              <p className="text-xs text-yellow-600">{validationError}</p>
            )}
            {wontSave}
          </div>
          <p className="text-muted-foreground text-xs">
            Enter a JavaScript expression that evaluates to true or false. Use @
            to reference previous node outputs.
          </p>
          <p className="text-muted-foreground text-xs">
            Regex: matchesRegex(@field, &quot;^0x&quot;). Inside the quotes, type
            each backslash twice, e.g. &quot;^\\d+$&quot;.
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * Extract dot-paths from the first element of the array referenced by arraySource.
 */
export function useArrayItemFields(arraySource: string | undefined): string[] {
  const executionLogs = useAtomValue(executionLogsAtom);
  const lastExecutionLogs = useAtomValue(lastExecutionLogsAtom);
  const nodes = useAtomValue(nodesAtom);

  return useMemo(() => {
    if (!arraySource) {
      return [];
    }

    const first = resolveArraySourceElement(
      arraySource,
      executionLogs,
      lastExecutionLogs.logs,
      nodes
    );
    if (!first) {
      return [];
    }

    const paths: string[] = [];
    extractObjectPaths(first, "", 0, paths);
    return paths;
  }, [arraySource, executionLogs, lastExecutionLogs, nodes]);
}

/** Sentinel value for the "Full element (no mapping)" select option. */
const FULL_ELEMENT_VALUE = "__full__";

// For Each fields component
function ForEachFields({
  config,
  onUpdateConfig,
  disabled,
}: {
  config: Record<string, unknown>;
  onUpdateConfig: (key: string, value: string) => void;
  disabled: boolean;
}) {
  const itemFields = useArrayItemFields(
    config?.arraySource as string | undefined
  );
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor="arraySource">Array Source</Label>
        <TemplateBadgeInput
          disabled={disabled}
          id="arraySource"
          onChange={(value) => onUpdateConfig("arraySource", value)}
          placeholder="e.g., {{Database Query.rows}} or {{HTTP Request.data.items}}"
          value={(config?.arraySource as string) || ""}
        />
        <p className="text-muted-foreground text-xs">
          Reference an array from a previous node. Use @ to select a field.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="mapExpression">Extract Field (optional)</Label>
        {itemFields.length > 0 ? (
          <Select
            disabled={disabled}
            onValueChange={(value) =>
              onUpdateConfig("mapExpression", value === FULL_ELEMENT_VALUE ? "" : value)
            }
            value={(config?.mapExpression as string) || FULL_ELEMENT_VALUE}
          >
            <SelectTrigger id="mapExpression">
              <SelectValue placeholder="Full element" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={FULL_ELEMENT_VALUE}>
                Full element (no mapping)
              </SelectItem>
              <SelectSeparator />
              {itemFields.map((field) => (
                <SelectItem key={field} value={field}>
                  <span className="font-mono text-xs">{field}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            disabled={disabled}
            id="mapExpression"
            onChange={(e) => onUpdateConfig("mapExpression", e.target.value)}
            placeholder="e.g., address or data.name"
            value={(config?.mapExpression as string) || ""}
          />
        )}
        <p className="text-muted-foreground text-xs">
          {itemFields.length > 0
            ? "Pick a field to extract from each element, or keep full element."
            : "Run the workflow once to see available fields, or type a dot-path manually."}
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="maxIterations">Max Items (optional)</Label>
        <Input
          disabled={disabled}
          id="maxIterations"
          min={0}
          onChange={(e) => {
            const raw = e.target.value.replace(/[^0-9]/g, "");
            onUpdateConfig("maxIterations", raw);
          }}
          placeholder="All"
          type="number"
          value={(config?.maxIterations as string) || ""}
        />
        <p className="text-muted-foreground text-xs">
          Leave empty or set to 0 to process all items. Negative values are not
          allowed.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="concurrency">Concurrency</Label>
        <Select
          disabled={disabled}
          onValueChange={(value) => {
            onUpdateConfig("concurrency", value);
            if (value !== "custom") {
              onUpdateConfig("concurrencyLimit", "");
            }
          }}
          value={(config?.concurrency as string) || "sequential"}
        >
          <SelectTrigger id="concurrency">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="sequential">Sequential (one at a time)</SelectItem>
            <SelectItem value="parallel">Parallel (all at once)</SelectItem>
            <SelectItem value="custom">Custom limit</SelectItem>
          </SelectContent>
        </Select>
        {(config?.concurrency as string) === "custom" && (
          <Input
            disabled={disabled}
            id="concurrencyLimit"
            min={2}
            onChange={(e) => {
              const raw = e.target.value.replace(/[^0-9]/g, "");
              onUpdateConfig("concurrencyLimit", raw);
            }}
            placeholder="e.g., 5"
            type="number"
            value={(config?.concurrencyLimit as string) || ""}
          />
        )}
        <p className="text-muted-foreground text-xs">
          Sequential runs one iteration at a time. Parallel runs all at once.
          Custom limit runs up to N iterations concurrently.
        </p>
      </div>
      <div className="rounded-lg border bg-muted/30 p-3">
        <p className="text-muted-foreground text-sm">
          Connect action nodes after this For Each to define the loop body.
          Optionally end with a Collect node to aggregate results. Without
          Collect, the loop runs as fire-and-forget. Inside the loop, use @ to
          reference <code className="text-xs">For Each.currentItem</code> for
          the current element and{" "}
          <code className="text-xs">For Each.index</code> for the iteration
          index.
        </p>
      </div>
    </>
  );
}

// Collect fields component (informational only)
function CollectFields() {
  return (
    <div className="space-y-3">
      <div className="rounded-lg border bg-muted/30 p-3">
        <p className="text-muted-foreground text-sm">
          Place this node after a For Each loop to gather iteration outputs into
          a single array. The Collect node marks the end of the loop body;
          nodes connected after Collect run once with the aggregated results.
        </p>
      </div>
      <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
        <p className="font-medium text-sm">Available outputs</p>
        <ul className="list-disc space-y-1 pl-4 text-muted-foreground text-sm">
          <li>
            <code className="text-xs">Collect.results</code>: Array of
            outputs, one entry per iteration (from the last body node before
            Collect)
          </li>
          <li>
            <code className="text-xs">Collect.count</code>: Number of
            completed iterations
          </li>
        </ul>
        <p className="text-muted-foreground text-xs">
          Without a Collect node, the loop runs as fire-and-forget with no
          aggregated output.
        </p>
      </div>
    </div>
  );
}

// State Get fields component
function StateGetFields({
  config,
  onUpdateConfig,
  disabled,
}: {
  config: Record<string, unknown>;
  onUpdateConfig: (key: string, value: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor="stateKey">Key</Label>
      <TemplateBadgeInput
        disabled={disabled}
        id="stateKey"
        onChange={(value) => onUpdateConfig("key", value)}
        placeholder="lastScannedBlock"
        value={(config?.key as string) || ""}
      />
      <p className="text-muted-foreground text-xs">
        Reads this workflow&apos;s own persistent state - it survives between
        runs and no other workflow can see it. Use @ to build the key from
        previous node values. The step outputs exists, value, and version
        (version is 0 when the key does not exist; feed it into State
        Set&apos;s expectedVersion for a safe read-modify-write, including the
        first write).
      </p>
    </div>
  );
}

// State Set fields component
function StateSetFields({
  config,
  onUpdateConfig,
  disabled,
}: {
  config: Record<string, unknown>;
  onUpdateConfig: (key: string, value: string) => void;
  disabled: boolean;
}) {
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor="stateSetKey">Key</Label>
        <TemplateBadgeInput
          disabled={disabled}
          id="stateSetKey"
          onChange={(value) => onUpdateConfig("key", value)}
          placeholder="lastScannedBlock"
          value={(config?.key as string) || ""}
        />
      </div>
      <div className="space-y-2">
        <Label>Value</Label>
        <TemplateCodeEditor
          disabled={disabled}
          editorOptions={{
            minimap: { enabled: false },
            lineNumbers: "on",
            scrollBeyondLastLine: false,
            fontSize: 12,
            wordBasedSuggestions: "off",
            quickSuggestions: false,
            wordWrap: "off",
          }}
          height="100px"
          label="Value"
          language="json"
          onChange={(v) => onUpdateConfig("value", v)}
          value={stateValueToEditorText(config?.value)}
        />
        <p className="text-muted-foreground text-xs">
          JSON objects and arrays are stored parsed, true/false as booleans,
          and numbers as numbers (a number too long to keep exactly, such as
          a wei amount, stays text). Anything else is stored as text.
          Max 8 KB per value, 100 keys per workflow.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="stateTtl">TTL (seconds, optional)</Label>
        <TemplateBadgeInput
          disabled={disabled}
          id="stateTtl"
          onChange={(value) => onUpdateConfig("ttl", value)}
          placeholder="No expiry"
          value={(config?.ttl as string) || ""}
        />
        <p className="text-muted-foreground text-xs">
          Seconds until the key expires and reads back as not-existing.
          Clamped to 365 days. Leave empty to keep the key until the workflow
          is deleted.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="stateExpectedVersion">
          expectedVersion (optional, advanced)
        </Label>
        <TemplateBadgeInput
          disabled={disabled}
          id="stateExpectedVersion"
          onChange={(value) => onUpdateConfig("expectedVersion", value)}
          placeholder="No compare-and-set"
          value={(config?.expectedVersion as string) || ""}
        />
        <p className="text-muted-foreground text-xs">
          Advanced: compare-and-set for cursor updates. Pass the version
          returned by State Get (as @ reference); the write only applies if
          the key has not changed since. On mismatch the step fails the run
          instead of silently overwriting, and the next run re-reads the
          current value.
        </p>
      </div>
    </>
  );
}

// System action fields wrapper - extracts conditional rendering to reduce complexity
function SystemActionFields({
  actionType,
  config,
  onUpdateConfig,
  disabled,
  nodeId,
}: {
  actionType: string;
  config: Record<string, unknown>;
  onUpdateConfig: (key: string, value: ConfigValue) => void;
  disabled: boolean;
  nodeId?: string;
}) {
  switch (actionType) {
    case "HTTP Request":
      return (
        <HttpRequestFields
          config={config}
          disabled={disabled}
          onUpdateConfig={onUpdateConfig}
        />
      );
    case "Database Query":
      return (
        <DatabaseQueryFields
          config={config}
          disabled={disabled}
          onUpdateConfig={onUpdateConfig}
        />
      );
    case "Condition":
      return (
        <ConditionFields
          config={config}
          disabled={disabled}
          nodeId={nodeId}
          onUpdateConfig={onUpdateConfig}
        />
      );
    case "For Each":
      return (
        <ForEachFields
          config={config}
          disabled={disabled}
          onUpdateConfig={onUpdateConfig}
        />
      );
    case "Collect":
      return <CollectFields />;
    case "State Get":
      return (
        <StateGetFields
          config={config}
          disabled={disabled}
          onUpdateConfig={onUpdateConfig}
        />
      );
    case "State Set":
      return (
        <StateSetFields
          config={config}
          disabled={disabled}
          onUpdateConfig={onUpdateConfig}
        />
      );
    default:
      return null;
  }
}

// System actions that don't have plugins
const SYSTEM_ACTIONS: Array<{ id: string; label: string }> = [
  { id: "HTTP Request", label: "HTTP Request" },
  { id: "Database Query", label: "Database Query" },
  { id: "Condition", label: "Condition" },
  { id: "For Each", label: "For Each" },
  { id: "Collect", label: "Collect" },
  { id: "State Get", label: "State Get" },
  { id: "State Set", label: "State Set" },
];

const SYSTEM_ACTION_IDS = SYSTEM_ACTIONS.map((a) => a.id);

// Build category mapping dynamically from plugins + System
function useCategoryData() {
  const nodes = useAtomValue(nodesAtom);
  const hasForEach = nodes.some(
    (n) => n.data?.config?.actionType === "For Each"
  );

  return useMemo(() => {
    const pluginCategories = getActionsByCategory();

    const systemActions = hasForEach
      ? SYSTEM_ACTIONS
      : SYSTEM_ACTIONS.filter((a) => a.id !== "Collect");

    // Build category map including System with both id and label
    const allCategories: Record<
      string,
      Array<{ id: string; label: string }>
    > = {
      System: systemActions,
    };

    for (const [category, actions] of Object.entries(pluginCategories)) {
      // Deduplicate by slug within each category. When the same action is
      // registered under two integrations, keep the first occurrence.
      const seen = new Set<string>();
      allCategories[category] = actions
        .filter((a) => {
          if (seen.has(a.slug)) {
            return false;
          }
          seen.add(a.slug);
          return true;
        })
        .map((a) => ({
          id: a.id,
          label: a.label,
        }));
    }

    return allCategories;
  }, [hasForEach]);
}

// Get category for an action type (supports both new IDs, labels, and legacy labels)
function getCategoryForAction(actionType: string): string | null {
  // Check system actions first
  if (SYSTEM_ACTION_IDS.includes(actionType)) {
    return "System";
  }

  // Use findActionById which handles legacy labels from plugin registry
  const action = findActionById(actionType);
  if (action?.category) {
    return action.category;
  }

  return null;
}

// Normalize action type to new ID format (handles legacy labels via findActionById)
function normalizeActionType(actionType: string): string {
  // Check system actions first - they use their label as ID
  if (SYSTEM_ACTION_IDS.includes(actionType)) {
    return actionType;
  }

  // Use findActionById which handles legacy labels and returns the proper ID
  const action = findActionById(actionType);
  if (action) {
    return action.id;
  }

  return actionType;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Complex UI logic with many conditional renders
export function ActionConfig({
  config,
  onUpdateConfig,
  disabled,
  isOwner = true,
  nodeId,
}: ActionConfigProps) {
  const actionType = (config?.actionType as string) || "";
  const categories = useCategoryData();
  // Deduplicate integrations by label for the Service dropdown.
  // When two integrations share a label, keep the one with more actions
  // to avoid Radix Select duplicate-value collisions.
  const integrations = useMemo(() => {
    const all = getAllIntegrations();
    const byLabel = new Map<string, (typeof all)[number]>();
    for (const i of all) {
      const existing = byLabel.get(i.label);
      if (!existing || i.actions.length > existing.actions.length) {
        byLabel.set(i.label, i);
      }
    }
    return Array.from(byLabel.values());
  }, []);

  const selectedCategory = actionType ? getCategoryForAction(actionType) : null;
  const [category, setCategory] = useState<string>(selectedCategory || "");
  const setIntegrationsVersion = useSetAtom(integrationsVersionAtom);
  const globalIntegrations = useAtomValue(integrationsAtom);
  const { push } = useOverlay();

  const [isAnonymous, setIsAnonymous] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/user")
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) {
          return;
        }
        const anon =
          data.isAnonymous ||
          data.email?.includes("@http://") ||
          data.email?.includes("@https://") ||
          data.email?.startsWith("temp-");
        setIsAnonymous(anon);
      })
      .catch(() => {
        /* intentional noop */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Sync category state when actionType changes (e.g., when switching nodes)
  useEffect(() => {
    const newCategory = actionType ? getCategoryForAction(actionType) : null;
    setCategory(newCategory || "");
  }, [actionType]);

  const { snapshot: featureSnapshot } = useFeatures();
  const [upgradeFeature, setUpgradeFeature] = useState<FeatureDefinition | null>(
    null
  );

  const isActionLocked = (actionId: string): FeatureDefinition | null => {
    const feature = resolveActionFeature(actionId);
    if (!feature) {
      return null;
    }
    const enabled =
      featureSnapshot?.enabledFeatureIds.includes(feature.id) ?? false;
    return enabled ? null : feature;
  };

  const handleCategoryChange = (newCategory: string): void => {
    setCategory(newCategory);
    const firstAvailable = categories[newCategory]?.find(
      (a) => isActionLocked(a.id) === null
    );
    if (firstAvailable) {
      onUpdateConfig("actionType", firstAvailable.id);
    }
  };

  const handleActionTypeChange = (value: string): void => {
    const lockedFeature = isActionLocked(value);
    if (lockedFeature) {
      setUpgradeFeature(lockedFeature);
      return;
    }
    onUpdateConfig("actionType", value);
  };

  // Adapter for plugin config components that expect (key, value: unknown).
  // Do NOT coerce to string: booleans (e.g. usePrivateMempool, sponsorGas)
  // must remain booleans. String() turns `false` into the truthy "false".
  const handlePluginUpdateConfig = (key: string, value: unknown): void => {
    onUpdateConfig(key, editorConfigValue(value));
  };

  // Get dynamic config fields for plugin actions
  const pluginAction = actionType ? findActionById(actionType) : null;

  // Determine the integration type for the current action
  const integrationType: IntegrationType | undefined = useMemo(() => {
    if (!actionType) {
      return;
    }

    // Check system actions first
    if (SYSTEM_ACTION_INTEGRATIONS[actionType]) {
      return SYSTEM_ACTION_INTEGRATIONS[actionType];
    }

    // Check plugin actions - prefer credentialIntegrationType for connection UI
    const action = findActionById(actionType);
    return (action?.credentialIntegrationType ?? action?.integration) as IntegrationType | undefined;
  }, [actionType]);

  // Check if action requires credentials (some like web3 read-only actions don't),
  // or only offers a connection to override the plugin's defaults
  const connectionMode = useMemo(
    () => actionConnectionMode(actionType),
    [actionType]
  );
  const requiresCredentials = connectionMode === "required";
  const optionalConnection = connectionMode === "optional";
  // Every step that reads the picked sender shows the picker, whatever its
  // integration (Robinhood Trade Stock Token included).
  const takesWeb3Connection = actionTakesWeb3Connection(actionType);
  const connectionType: IntegrationType | undefined = takesWeb3Connection
    ? "web3"
    : integrationType;
  // Protocol writes, typed-data signing and Solana writes never read it, so
  // they say who sends instead. Signed-out viewers keep the sign-in prompt.
  const senderNote =
    connectionType === "web3"
      ? fixedSenderNote(actionType, config?.network)
      : null;
  const showsSenderNote =
    senderNote !== null && !(isAnonymous && requiresCredentials);

  let connectionLabel = "Connection";
  let connectionHelp = "API key or OAuth credentials for this service";
  if (connectionType === "web3") {
    connectionLabel = "Web3 Connection";
    connectionHelp =
      "Which wallet is the sender (msg.sender) for this transaction. The workflow's wallet sends as itself; a Safe sends through the primary wallet, which signs and pays its gas.";
  } else if (optionalConnection) {
    connectionLabel = "Connection (optional)";
    connectionHelp =
      "Optional settings for this service. Choose None to use the defaults.";
  }

  // Check if there are existing connections for this integration type
  const hasExistingConnections = useMemo(() => {
    if (!integrationType) {
      return false;
    }
    return globalIntegrations.some((i) => i.type === integrationType);
  }, [integrationType, globalIntegrations]);

  const handleAddSecondaryConnection = () => {
    if (integrationType) {
      push(ConfigureConnectionOverlay, {
        type: integrationType,
        onSuccess: (integrationId: string) => {
          setIntegrationsVersion((v) => v + 1);
          onUpdateConfig("integrationId", integrationId);
        },
      });
    }
  };

  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Label className="ml-1" htmlFor="actionCategory">
              Service
            </Label>
            {pluginAction?.docUrl && (
              <a
                className="mr-1 inline-flex items-center text-muted-foreground text-xs hover:text-primary"
                href={pluginAction.docUrl}
                rel="noopener noreferrer"
                target="_blank"
              >
                Docs &#x2197;
              </a>
            )}
          </div>
          <Select
            disabled={disabled}
            onValueChange={handleCategoryChange}
            value={category || undefined}
          >
            <SelectTrigger className="w-full" id="actionCategory">
              <SelectValue placeholder="Select category" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="System">
                <div className="flex items-center gap-2">
                  <Settings className="size-4" />
                  <span>System</span>
                </div>
              </SelectItem>
              <SelectSeparator />
              {integrations.map((integration) => (
                <SelectItem key={integration.type} value={integration.label}>
                  <div className="flex items-center gap-2">
                    <IntegrationIcon
                      className="size-4"
                      integration={integration.type}
                    />
                    <span>{integration.label}</span>
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-2">
          <Label className="ml-1" htmlFor="actionType">
            Action
          </Label>
          <Select
            disabled={disabled || !category}
            onValueChange={handleActionTypeChange}
            value={normalizeActionType(actionType) || undefined}
          >
            <SelectTrigger className="w-full" id="actionType">
              <SelectValue placeholder="Select action" />
            </SelectTrigger>
            <SelectContent>
              {category &&
                categories[category]?.map((action) => {
                  const lockedFeature = isActionLocked(action.id);
                  return (
                    <SelectItem
                      data-locked={lockedFeature ? "true" : undefined}
                      key={action.id}
                      value={action.id}
                    >
                      <span className="flex items-center gap-1.5">
                        {lockedFeature && (
                          <Gem className="size-3 text-[var(--color-text-accent)]" />
                        )}
                        <span
                          className={lockedFeature ? "opacity-70" : undefined}
                        >
                          {action.label}
                        </span>
                      </span>
                    </SelectItem>
                  );
                })}
            </SelectContent>
          </Select>
        </div>
      </div>

      {connectionType === "web3" &&
        requiresCredentials &&
        !isAnonymous &&
        signsWithWorkflowWallet(actionType, config?.network) && (
          <WorkflowWalletField
            use={workflowWalletUse(
              actionType,
              config?.web3Connection,
              config?.network
            )}
          />
        )}

      {connectionType &&
        isOwner &&
        (requiresCredentials ||
          SYSTEM_ACTION_INTEGRATIONS[actionType] ||
          ((optionalConnection || takesWeb3Connection) && !isAnonymous)) &&
        (showsSenderNote ? (
          <p className="ml-1 text-muted-foreground text-sm">{senderNote}</p>
        ) : isAnonymous && requiresCredentials ? (
          <div className="rounded-lg border bg-muted/50 p-3">
            <p className="text-muted-foreground text-sm">
              Please sign in to add a connection.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="ml-1 flex items-center justify-between">
              <div className="flex items-center gap-1">
                <Label
                  htmlFor={
                    connectionType === "web3" ? "web3Connection" : undefined
                  }
                >
                  {connectionLabel}
                </Label>
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <HelpCircle className="size-3.5 text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent>
                      <p>{connectionHelp}</p>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </div>
              {connectionType !== "web3" &&
                hasExistingConnections &&
                !getIntegration(connectionType)?.singleConnection && (
                  <Button
                    className="size-6"
                    disabled={disabled}
                    onClick={handleAddSecondaryConnection}
                    size="icon"
                    variant="ghost"
                  >
                    <Plus className="size-4" />
                  </Button>
                )}
            </div>
            {connectionType === "web3" ? (
              <Web3ConnectionSelect
                disabled={disabled}
                network={(config?.network as string) || undefined}
                onChange={(val) => onUpdateConfig("web3Connection", val)}
                safesAllowed={actionTakesSafeSender(actionType)}
                value={(config?.web3Connection as string) || undefined}
              />
            ) : (
              <IntegrationSelector
                disabled={disabled}
                integrationType={connectionType}
                onChange={(id) => onUpdateConfig("integrationId", id)}
                optional={optionalConnection}
                value={(config?.integrationId as string) || ""}
              />
            )}
          </div>
        ))}

      {/* System actions - hardcoded config fields */}
      <SystemActionFields
        actionType={(config?.actionType as string) || ""}
        config={config}
        disabled={disabled}
        nodeId={nodeId}
        onUpdateConfig={onUpdateConfig}
      />

      {/* Plugin actions - declarative config fields */}
      {pluginAction &&
        !SYSTEM_ACTION_IDS.includes(actionType) &&
        !(isAnonymous && requiresCredentials) && (
          <ActionConfigRenderer
            config={config}
            disabled={disabled}
            fields={pluginAction.configFields}
            nodeId={nodeId}
            onUpdateConfig={handlePluginUpdateConfig}
          />
        )}
      <FeatureUpgradeDialog
        feature={upgradeFeature}
        onOpenChange={(open) => {
          if (!open) {
            setUpgradeFeature(null);
          }
        }}
        open={upgradeFeature !== null}
      />
    </>
  );
}
