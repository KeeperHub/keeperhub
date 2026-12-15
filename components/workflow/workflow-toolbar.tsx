"use client";

import { useReactFlow } from "@xyflow/react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import {
  Check,
  Copy,
  Download,
  Eye,
  Globe,
  Link2,
  Loader2,
  Lock,
  Play,
  Save,
  Settings2,
  Square,
  Store,
  TextCursorInput,
  Trash2,
} from "lucide-react";
import { nanoid } from "nanoid";
import { usePathname, useRouter } from "next/navigation";
import {
  type CSSProperties,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast, useSonner } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MobileNav } from "@/components/mobile-nav";
import { useSwitcherOffering } from "@/components/organization/org-switch-runner";
import { OrgSwitcher } from "@/components/organization/org-switcher";
import { ViewOnlyTooltip } from "@/components/organization/view-only-tooltip";
import { GoLiveOverlay } from "@/components/overlays/go-live-overlay";
import { ListingOverlay } from "@/components/overlays/listing-overlay";
import { ManualRunInputOverlay } from "@/components/overlays/manual-run-input-overlay";
import { WalletToolbarButton } from "@/components/workflow/wallet-toolbar-button";
import { toastStepsNeedingSender } from "@/lib/client/needs-sender-toast";
import { stepNeedsSender } from "@/lib/workflow/web3-connection";
import { BUILTIN_NODE_ID } from "@/lib/workflow/editor/builtin-variables";
import { useAuthPrompt } from "@/components/auth/provider";
import { isAnonymousUser } from "@/lib/is-anonymous";
import {
  ApiError,
  api,
  DUPLICATE_ERROR_TOAST,
  type Project,
  type Tag,
  WORKFLOW_SAVE_ERROR_TOAST,
  workflowSaveErrorMessage,
} from "@/lib/api-client";
import { useProjects, useTags } from "@/lib/hooks/use-org-data";
import { useOrgAccess } from "@/lib/hooks/use-org-access";
import {
  READ_ONLY_LABEL,
  VIEWER_DISABLED_REASON,
} from "@/lib/organization/role-label";
import {
  PREVIEW_LABEL,
  USE_TEMPLATE_IMPORTING,
  USE_TEMPLATE_LABEL,
  USE_TEMPLATE_TEXT,
} from "@/lib/workflow/use-template-copy";
import { VersionPreviewBanner } from "./version-preview-banner";
import { useSession } from "@/lib/auth-client";
import { refetchSidebar } from "@/lib/refetch-sidebar";
import { getCustomLogo } from "@/lib/workflow/editor/extension-registry";
import { integrationsAtom } from "@/lib/integrations-store";
import {
  SYSTEM_ACTION_INTEGRATIONS,
  SYSTEM_INTEGRATION_LABELS,
} from "@/lib/integrations/system";
import type { IntegrationType } from "@/lib/types/integration";
import { cn } from "@/lib/utils";
import { runWorkflowValidationPreflight } from "@/lib/workflow/editor/run-validation";
import {
  buildManualRunRequestBody,
  shouldCollectManualRunInput,
} from "@/lib/workflow/editor/manual-run-input";
import { evaluateShowWhen, type ShowWhen } from "@/lib/workflow/editor/show-when";
import { getMissingListEntryFields } from "@/lib/workflow/validation/action-config";
import { ensureSavedBeforeRun } from "@/lib/workflow/run-preflight";
import {
  addNodeAtom,
  canRedoAtom,
  canUndoAtom,
  cancelPendingAutosave,
  canvasNodeStatus,
  clearWorkflowAtom,
  currentExecutionIdAtom,
  currentWorkflowIdAtom,
  currentWorkflowInputSchemaAtom,
  currentWorkflowIsListedAtom,
  currentWorkflowListedAtAtom,
  currentWorkflowListedSlugAtom,
  currentWorkflowNameAtom,
  currentWorkflowOutputMappingAtom,
  currentWorkflowPriceUsdcAtom,
  currentWorkflowShareExecutionStatusAtom,
  currentWorkflowPublicTagsAtom,
  currentWorkflowVisibilityAtom,
  deleteEdgeAtom,
  deleteNodeAtom,
  edgesAtom,
  hasUnsavedChangesAtom,
  isExecutingAtom,
  isGeneratingAtom,
  isSavingAtom,
  isWorkflowEnabled,
  isWorkflowOwnerAtom,
  workflowGitHubAtom,
  isWorkflowViewerAtom,
  type NodeRunStatus,
  nodesAtom,
  previewVersionAtom,
  propertiesPanelActiveTabAtom,
  redoAtom,
  rightPanelWidthAtom,
  runsRefreshTriggerAtom,
  selectedEdgeAtom,
  selectedExecutionIdAtom,
  selectedNodeAtom,
  shouldShowEnableSwitch,
  workflowDeletedAtAtom,
  workflowEnableToggleAtom,
  triggerExecuteAtom,
  undoAtom,
  updateNodeDataAtom,
  type WorkflowEdge,
  type WorkflowNode,
  WorkflowTriggerEnum,
  type WorkflowVisibility,
} from "@/lib/workflow/store";
import { extraUnsavedAtom, flushExtraSaves } from "@/lib/workflow/extra-saves";
import { findStoredRefTokens } from "@/lib/workflow/template-ref";
import {
  findActionById,
  flattenConfigFields,
  getIntegration,
  getIntegrationLabels,
} from "@/plugins/registry";
import { Panel } from "../ai-elements/panel";
import {
  CONFIGURATION_OVERLAY_OPTIONS,
  ConfigurationOverlay,
} from "../overlays/configuration-overlay";
import { ConfirmOverlay } from "../overlays/confirm-overlay";
import { useOverlay } from "../overlays/overlay-provider";
import { WorkflowIOOverlay } from "../overlays/workflow-io-overlay";
import { WorkflowIssuesOverlay } from "../overlays/workflow-issues-overlay";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../ui/tooltip";
import { UserMenu } from "../workflows/user-menu";
import { STEP_SIZE } from "./use-show-step-settings";

type WorkflowToolbarProps = {
  workflowId?: string;
  persistent?: boolean;
};

// Helper functions to reduce complexity
function updateNodesStatus(
  nodes: WorkflowNode[],
  updateNodeData: (update: {
    id: string;
    data: { status?: NodeRunStatus };
  }) => void,
  status: NodeRunStatus
) {
  for (const node of nodes) {
    updateNodeData({ id: node.id, data: { status } });
  }
}

const CONFIG_FIELD_HIGHLIGHT_CLASSES = [
  "ring-2",
  "ring-primary",
  "ring-offset-2",
] as const;

function focusConfigFieldWhenReady(
  fieldKey: string,
  attempt = 0
): void {
  const element = document.getElementById(fieldKey);

  if (!element) {
    if (attempt < 20) {
      window.setTimeout(
        () => focusConfigFieldWhenReady(fieldKey, attempt + 1),
        50
      );
    }
    return;
  }

  element.scrollIntoView({
    behavior: "smooth",
    block: "center",
  });
  element.focus({ preventScroll: true });
  element.classList.add(...CONFIG_FIELD_HIGHLIGHT_CLASSES);

  window.setTimeout(() => {
    element.classList.remove(...CONFIG_FIELD_HIGHLIGHT_CLASSES);
  }, 1600);
}

type MissingIntegrationInfo = {
  integrationType: IntegrationType;
  integrationLabel: string;
  nodeNames: string[];
};

// Type for broken template reference info
type BrokenTemplateReferenceInfo = {
  nodeId: string;
  nodeLabel: string;
  brokenReferences: Array<{
    fieldKey: string;
    fieldLabel: string;
    referencedNodeId: string;
    displayText: string;
  }>;
};

// Extract template variables from a string and check if they reference existing nodes
function extractTemplateReferences(
  value: unknown
): Array<{ nodeId: string; displayText: string }> {
  if (typeof value !== "string") {
    return [];
  }

  return findStoredRefTokens(value).map((ref) => ({
    nodeId: ref.nodeId,
    displayText: ref.rest,
  }));
}

// Recursively extract all template references from a config object
function extractAllTemplateReferences(
  config: Record<string, unknown>,
  prefix = ""
): Array<{ field: string; nodeId: string; displayText: string }> {
  const results: Array<{ field: string; nodeId: string; displayText: string }> =
    [];

  for (const [key, value] of Object.entries(config)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;

    if (typeof value === "string") {
      const refs = extractTemplateReferences(value);
      for (const ref of refs) {
        results.push({ field: fieldPath, ...ref });
      }
    } else if (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      results.push(
        ...extractAllTemplateReferences(
          value as Record<string, unknown>,
          fieldPath
        )
      );
    }
  }

  return results;
}

// Get broken template references for workflow nodes
function getBrokenTemplateReferences(
  nodes: WorkflowNode[]
): BrokenTemplateReferenceInfo[] {
  const nodeIds = new Set(nodes.map((n) => n.id));
  const brokenByNode: BrokenTemplateReferenceInfo[] = [];

  for (const node of nodes) {
    // Skip disabled nodes
    if (node.data.enabled === false) {
      continue;
    }

    const config = node.data.config as Record<string, unknown> | undefined;
    if (!config || typeof config !== "object") {
      continue;
    }

    const allRefs = extractAllTemplateReferences(config);
    const brokenRefs = allRefs.filter(
      (ref) => ref.nodeId !== BUILTIN_NODE_ID && !nodeIds.has(ref.nodeId)
    );

    if (brokenRefs.length > 0) {
      // Get action for label lookups
      const actionType = config.actionType as string | undefined;
      const action = actionType ? findActionById(actionType) : undefined;
      const flatFields = action ? flattenConfigFields(action.configFields) : [];

      brokenByNode.push({
        nodeId: node.id,
        nodeLabel: node.data.label || action?.label || "Unnamed Step",
        brokenReferences: brokenRefs.map((ref) => {
          // Look up human-readable field label
          const configField = flatFields.find((f) => f.key === ref.field);
          return {
            fieldKey: ref.field,
            fieldLabel: configField?.label || ref.field,
            referencedNodeId: ref.nodeId,
            displayText: ref.displayText,
          };
        }),
      });
    }
  }

  return brokenByNode;
}

// Type for missing required fields info
type MissingRequiredFieldInfo = {
  nodeId: string;
  nodeLabel: string;
  missingFields: Array<{
    fieldKey: string;
    fieldLabel: string;
  }>;
};

// Check if a field value is effectively empty
function isFieldEmpty(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  if (typeof value === "string" && value.trim() === "") {
    return true;
  }
  return false;
}

// Check if a conditional field should be shown based on current config
function shouldShowField(
  field: { showWhen?: ShowWhen },
  config: Record<string, unknown>
): boolean {
  return evaluateShowWhen(field.showWhen, config);
}

// Get missing required fields for a single node
function getNodeMissingFields(
  node: WorkflowNode
): MissingRequiredFieldInfo | null {
  if (node.data.enabled === false) {
    return null;
  }

  const config = node.data.config as Record<string, unknown> | undefined;
  const actionType = config?.actionType as string | undefined;
  if (!actionType) {
    return null;
  }

  const action = findActionById(actionType);
  if (!action) {
    return null;
  }

  // Flatten grouped fields to check all required fields
  const flatFields = flattenConfigFields(action.configFields);

  const missingFields = flatFields
    .filter(
      (field) =>
        field.required &&
        shouldShowField(field, config || {}) &&
        isFieldEmpty(config?.[field.key])
    )
    .map((field) => ({
      fieldKey: field.key,
      fieldLabel: field.label,
    }));

  // An incomplete list builder entry blocks Run like a missing required field.
  const missingEntryFields = flatFields
    .filter((field) => shouldShowField(field, config || {}))
    .flatMap((field) =>
      getMissingListEntryFields(field, config?.[field.key]).map(
        (missingEntry) => ({
          fieldKey: `${field.key}[${missingEntry.entryIndex}].${missingEntry.fieldKey}`,
          fieldLabel: `${missingEntry.entryLabel} ${missingEntry.entryIndex + 1}: ${missingEntry.fieldLabel}`,
        })
      )
    );

  // A copy off a Safe not in the organization's wallets has no sender yet.
  const missingSender = stepNeedsSender(config)
    ? [{ fieldKey: "web3Connection", fieldLabel: "Sender (Web3 Connection)" }]
    : [];

  const allMissingFields = [
    ...missingFields,
    ...missingEntryFields,
    ...missingSender,
  ];

  if (allMissingFields.length === 0) {
    return null;
  }

  return {
    nodeId: node.id,
    nodeLabel: node.data.label || action.label || "Unnamed Step",
    missingFields: allMissingFields,
  };
}

// Get missing required fields for workflow nodes
function getMissingRequiredFields(
  nodes: WorkflowNode[]
): MissingRequiredFieldInfo[] {
  return nodes
    .map(getNodeMissingFields)
    .filter((result): result is MissingRequiredFieldInfo => result !== null);
}

// Get missing integrations for workflow nodes
// Uses the plugin registry to determine which integrations are required
// Also handles built-in actions that aren't in the plugin registry
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Upstream function - preserving original structure for easier merges
function getMissingIntegrations(
  nodes: WorkflowNode[],
  userIntegrations: Array<{ id: string; type: IntegrationType }>
): MissingIntegrationInfo[] {
  const userIntegrationTypes = new Set(userIntegrations.map((i) => i.type));
  const userIntegrationIds = new Set(userIntegrations.map((i) => i.id));
  const missingByType = new Map<IntegrationType, string[]>();
  const integrationLabels = getIntegrationLabels();

  for (const node of nodes) {
    // Skip disabled nodes
    if (node.data.enabled === false) {
      continue;
    }

    const actionType = node.data.config?.actionType as string | undefined;
    if (!actionType) {
      continue;
    }

    // Look up the integration type from the plugin registry first
    const action = findActionById(actionType);
    // Fall back to built-in action integrations for actions not in the registry
    const requiredIntegrationType =
      action?.integration || SYSTEM_ACTION_INTEGRATIONS[actionType];

    if (!requiredIntegrationType) {
      continue;
    }

    // Skip integrations that don't require credentials (e.g., webhook)
    const plugin = getIntegration(requiredIntegrationType);
    if (plugin && plugin.requiresCredentials === false) {
      continue;
    }

    // Check if this node has a valid integrationId configured
    // The integration must exist (not just be configured)
    const configuredIntegrationId = node.data.config?.integrationId as
      | string
      | undefined;
    const hasValidIntegration =
      configuredIntegrationId &&
      userIntegrationIds.has(configuredIntegrationId);
    if (hasValidIntegration) {
      continue;
    }

    // Check if user has any integration of this type
    if (!userIntegrationTypes.has(requiredIntegrationType)) {
      const existing = missingByType.get(requiredIntegrationType) || [];
      // Use human-readable label from registry if no custom label
      const actionInfo = findActionById(actionType);
      existing.push(node.data.label || actionInfo?.label || actionType);
      missingByType.set(requiredIntegrationType, existing);
    }
  }

  return Array.from(missingByType.entries()).map(
    ([integrationType, nodeNames]) => ({
      integrationType,
      integrationLabel:
        integrationLabels[integrationType] ||
        SYSTEM_INTEGRATION_LABELS[integrationType] ||
        integrationType,
      nodeNames,
    })
  );
}

type ExecuteTestWorkflowParams = {
  workflowId: string;
  /** The Manual-trigger input the author supplied, merged into the run's data. */
  input: Record<string, unknown>;
  nodes: WorkflowNode[];
  updateNodeData: (update: {
    id: string;
    data: { status?: NodeRunStatus };
  }) => void;
  pollingIntervalRef: React.MutableRefObject<NodeJS.Timeout | null>;
  setIsExecuting: (value: boolean) => void;
  setSelectedExecutionId: (value: string | null) => void;
  setCurrentExecutionId: (value: string | null) => void;
  onExecutionStarted?: () => void;
};

/**
 * Start one test execution and begin polling it.
 *
 * Returns whether the execution was accepted. The failure path reports itself
 * through a toast (there is no single caller to receive an error), so the return
 * value is what lets a caller keep the author's input on screen instead of
 * throwing it away: a run rejected at the concurrency check is retryable, and
 * retyping the payload to retry is the cost of not knowing.
 */
async function executeTestWorkflow({
  workflowId,
  input,
  nodes,
  updateNodeData,
  pollingIntervalRef,
  setIsExecuting,
  setSelectedExecutionId,
  setCurrentExecutionId,
  onExecutionStarted,
}: ExecuteTestWorkflowParams): Promise<boolean> {
  // Set all nodes to idle first
  updateNodesStatus(nodes, updateNodeData, "idle");

  // Immediately set trigger nodes to running for instant visual feedback
  for (const node of nodes) {
    if (node.data.type === "trigger") {
      updateNodeData({ id: node.id, data: { status: "running" } });
    }
  }

  try {
    // Start the execution via API
    const response = await fetch(`/api/workflow/${workflowId}/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      // `input` is the collected Manual-trigger payload, or `{}` for a workflow
      // that declares none: the same body a listed workflow receives from a
      // caller, which is what makes `{{Manual.data.<field>}}` resolve here.
      body: JSON.stringify(buildManualRunRequestBody(input)),
    });

    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const message =
        typeof body?.error === "string"
          ? body.error
          : "Failed to execute workflow";
      throw new Error(message);
    }

    const result = await response.json();

    // Select the new execution and track its ID for cancel support
    setSelectedExecutionId(result.executionId);
    setCurrentExecutionId(result.executionId);

    // Signal the Runs panel to refresh immediately
    onExecutionStarted?.();

    // Poll for execution status updates
    const pollInterval = setInterval(async () => {
      // Skip if polling was cancelled (e.g. user clicked Stop)
      if (!pollingIntervalRef.current) {
        return;
      }

      try {
        const statusData = await api.workflow.getExecutionStatus(
          result.executionId
        );

        // Skip update if cancelled while fetch was in-flight
        if (!pollingIntervalRef.current) {
          return;
        }

        // Update node statuses based on the execution logs
        for (const nodeStatus of statusData.nodeStatuses) {
          updateNodeData({
            id: nodeStatus.nodeId,
            data: { status: canvasNodeStatus(nodeStatus) },
          });
        }

        // Stop polling if execution is complete
        if (statusData.status !== "running") {
          if (pollingIntervalRef.current) {
            clearInterval(pollingIntervalRef.current);
            pollingIntervalRef.current = null;
          }

          setIsExecuting(false);
          setCurrentExecutionId(null);

          // Reset nodes to idle when cancelled (steps may show stale "success" from runtime)
          if (statusData.status === "cancelled") {
            updateNodesStatus(nodes, updateNodeData, "idle");
          }
        }
      } catch (error) {
        console.error("Failed to poll execution status:", error);
      }
    }, 500); // Poll every 500ms

    pollingIntervalRef.current = pollInterval;
    return true;
  } catch (error) {
    console.error("Failed to execute workflow:", error);
    toast.error(
      error instanceof Error ? error.message : "Failed to execute workflow"
    );
    updateNodesStatus(nodes, updateNodeData, "error");
    setIsExecuting(false);
    setCurrentExecutionId(null);
    return false;
  }
}

// Hook for workflow handlers
type WorkflowHandlerParams = {
  currentWorkflowId: string | null;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  updateNodeData: (update: {
    id: string;
    data: { status?: NodeRunStatus };
  }) => void;
  isExecuting: boolean;
  setIsExecuting: (value: boolean) => void;
  setIsSaving: (value: boolean) => void;
  hasUnsavedChanges: boolean;
  setHasUnsavedChanges: (value: boolean) => void;
  setActiveTab: (value: string) => void;
  setNodes: (nodes: WorkflowNode[]) => void;
  setEdges: (edges: WorkflowEdge[]) => void;
  setSelectedNodeId: (id: string | null) => void;
  setSelectedExecutionId: (id: string | null) => void;
  currentExecutionId: string | null;
  setCurrentExecutionId: (id: string | null) => void;
  userIntegrations: Array<{ id: string; type: IntegrationType }>;
};

function useWorkflowHandlers({
  currentWorkflowId,
  nodes,
  edges,
  updateNodeData,
  isExecuting,
  setIsExecuting,
  setIsSaving,
  hasUnsavedChanges,
  setHasUnsavedChanges,
  setActiveTab,
  setNodes,
  setEdges,
  setSelectedNodeId,
  setSelectedExecutionId,
  currentExecutionId,
  setCurrentExecutionId,
  userIntegrations,
}: WorkflowHandlerParams) {
  const { open: openOverlay, push: pushOverlay } = useOverlay();
  const pollingIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const isPreflightingRef = useRef(false);
  const [isPreflighting, setIsPreflighting] = useState(false);
  // True only while the input prompt is on screen. isPreflighting covers the
  // whole window from the first click to the release and the prompt occupies
  // most of it, so the Run button needs to be able to tell the two apart rather
  // than reporting a check that is not running.
  const [isAwaitingManualInput, setIsAwaitingManualInput] = useState(false);
  const setRunsRefreshTrigger = useSetAtom(runsRefreshTriggerAtom);
  const previewVersion = useAtomValue(previewVersionAtom);
  const workflowGitHub = useAtomValue(workflowGitHubAtom);
  const inputSchema = useAtomValue(currentWorkflowInputSchemaAtom);

  // Cleanup polling interval on unmount
  useEffect(
    () => () => {
      if (pollingIntervalRef.current) {
        clearInterval(pollingIntervalRef.current);
      }
    },
    []
  );

  const saveWorkflow = async (): Promise<boolean> => {
    if (!currentWorkflowId) {
      return false;
    }
    if (workflowGitHub) {
      toast.info(
        `This workflow is managed in GitHub at ${workflowGitHub.repository}/${workflowGitHub.path}. Change it with a pull request.`
      );
      return false;
    }

    setIsSaving(true);
    // Cancel before the await, not after: an edit made while this save is in
    // flight schedules a new autosave that must survive; only the schedule
    // this save supersedes should be dropped.
    cancelPendingAutosave();
    try {
      // Settings saved beside the canvas (alerts) go too; they keep their own flag.
      await flushExtraSaves();
      await api.workflow.update(currentWorkflowId, { nodes, edges });
      setHasUnsavedChanges(false);
      return true;
    } catch (error) {
      console.error("Failed to save workflow:", error);
      toast.error(
        workflowSaveErrorMessage(
          error,
          "Failed to save workflow. Please try again."
        ),
        WORKFLOW_SAVE_ERROR_TOAST
      );
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  const handleSave = async () => {
    await saveWorkflow();
  };

  const startWorkflowExecution = async (
    input: Record<string, unknown> = {}
  ): Promise<boolean> => {
    if (!currentWorkflowId) {
      return false;
    }

    // Switch to Runs tab when starting a test run
    setActiveTab("runs");

    // Deselect all nodes and edges
    setNodes(nodes.map((node) => ({ ...node, selected: false })));
    setEdges(edges.map((edge) => ({ ...edge, selected: false })));
    setSelectedNodeId(null);

    setIsExecuting(true);
    // The preflight guards are deliberately not cleared here. handleExecute
    // checks `isExecuting`, which this line has already set and which stays true
    // for the whole execution, so the button is protected from a second run
    // immediately; the guards belong to whatever opened them. executeWorkflow's
    // finally clears them when no prompt was opened, and the prompt's onClose
    // clears them when it is submitted or dismissed. Clearing them here is what
    // let a start that failed with the prompt still open leave Cmd+Enter live
    // behind it, where the next press stacked a second prompt over the payload
    // the author was still looking at.

    const started = await executeTestWorkflow({
      workflowId: currentWorkflowId,
      input,
      nodes,
      updateNodeData,
      pollingIntervalRef,
      setIsExecuting,
      setSelectedExecutionId,
      setCurrentExecutionId,
      onExecutionStarted: () => setRunsRefreshTrigger((c) => c + 1),
    });
    // Don't set executing to false here - let polling handle it
    return started;
  };

  const executeWorkflow = async () => {
    if (!currentWorkflowId) {
      toast.error("Please save the workflow before executing");
      return;
    }

    // Prevent duplicate save, validation and simulation requests while the
    // first preflight is still running.
    if (isPreflightingRef.current) {
      return;
    }

    isPreflightingRef.current = true;
    setIsPreflighting(true);

    // Set when the input overlay opens, which then holds the guards for as long
    // as it is on screen: the author needs the Run button and Cmd+Enter to be
    // inert while they are filling in a payload, or the next start replaces the
    // overlay - and the typed input - with a fresh prefilled one.
    let inputOverlayOpened = false;

    // Single entry point for the Run button and both Run Anyway paths. A Manual
    // workflow that declares an inputSchema gets the input prompt first, so the
    // values reach the execute request instead of the run starting with `{}`
    // (which left every `{{Manual.data.<field>}}` reference undefined).
    const startOrCollectInput = async () => {
      if (!shouldCollectManualRunInput(nodes, inputSchema)) {
        await startWorkflowExecution({});
        return;
      }
      inputOverlayOpened = true;
      // The prompt takes the guards here rather than inheriting them from the
      // frame above. The issues overlay calls this function directly (its Run
      // Anyway action), and by then executeWorkflow's finally has already
      // released them, because inputOverlayOpened was still false when
      // onOpenIssues returned. Without this the prompt opened with Cmd+Enter
      // live behind it, and the next press re-ran the preflight and replaced the
      // stack - discarding the payload the author was part-way through.
      isPreflightingRef.current = true;
      setIsPreflighting(true);
      setIsAwaitingManualInput(true);
      pushOverlay(
        ManualRunInputOverlay,
        {
          inputSchema: inputSchema ?? {},
          onSubmit: startWorkflowExecution,
        },
        {
          // A stray backdrop click or an Escape must not discard a payload the
          // author is part-way through.
          closeOnBackdropClick: false,
          closeOnEscape: false,
          // Wider than the default lg: the prompt carries the declared fields
          // beside the JSON, and at lg a side column would leave roughly 250px
          // for the payload the author is editing.
          size: "2xl",
          onClose: () => {
            // Every dismissal that is not a submission releases the guards: a
            // dismissed overlay leaves nothing running, and holding them would
            // strand the Run button.
            isPreflightingRef.current = false;
            setIsPreflighting(false);
            setIsAwaitingManualInput(false);
          },
        }
      );
    };

    try {
      // The server executes the stored definition, not the canvas state, so
      // edits still waiting on the debounced autosave must be flushed first.
      // saveWorkflow already toasts on failure, so a failed flush aborts quietly.
      const saved = await ensureSavedBeforeRun({
        hasUnsavedChanges,
        isPreviewingVersion: previewVersion !== null,
        save: saveWorkflow,
      });
      if (!saved) {
        return;
      }

      await runWorkflowValidationPreflight({
        workflowId: currentWorkflowId,
        nodes,
        onOpenIssues: ({
          validationErrors,
          validationWarnings,
          onRunAnyway,
        }) => {
          openOverlay(WorkflowIssuesOverlay, {
            issues: {
              brokenReferences: [],
              missingRequiredFields: [],
              missingIntegrations: [],
              validationErrors,
              validationWarnings,
            },
            onGoToStep: handleGoToStep,
            onRunAnyway,
          });
        },
        onStartWorkflowExecution: startOrCollectInput,
        onError: (message) => toast.error(message),
      });
    } finally {
      // A run that started took the guards over, and an open overlay owns them
      // until it is submitted or dismissed. Clearing them here is what released
      // them for the whole time the modal was up.
      if (!inputOverlayOpened) {
        isPreflightingRef.current = false;
        setIsPreflighting(false);
      }
    }
  };

  const handleCancel = async (): Promise<void> => {
    // Best-effort cancel via API (may fail if execution already completed)
    if (currentExecutionId) {
      try {
        await api.workflow.cancelExecution(currentExecutionId);
      } catch {
        // Execution may have already completed
      }
    }

    // Stop polling
    if (pollingIntervalRef.current) {
      clearInterval(pollingIntervalRef.current);
      pollingIntervalRef.current = null;
    }

    setIsExecuting(false);
    setCurrentExecutionId(null);

    // Reset all node statuses to idle
    updateNodesStatus(nodes, updateNodeData, "idle");

    toast.success("Workflow execution cancelled");
  };

  const handleGoToStep = (nodeId: string, fieldKey?: string) => {
    setSelectedNodeId(nodeId);
    setActiveTab("properties");

    // The issues overlay closes immediately after this callback. Give the
    // selected node's Properties panel one render turn before polling for the
    // affected field; otherwise a same-id field from the previous node can be
    // focused before the panel updates.
    if (fieldKey) {
      window.setTimeout(() => focusConfigFieldWhenReady(fieldKey), 100);
    }
  };

  /**
   * Get workflow validation issues (broken refs, missing fields, missing integrations).
   * Returns null if no issues found.
   */
  const getWorkflowIssues = () => {
    const brokenRefs = getBrokenTemplateReferences(nodes);
    const missingFields = getMissingRequiredFields(nodes);
    const missingIntegrations = getMissingIntegrations(nodes, userIntegrations);

    if (
      brokenRefs.length > 0 ||
      missingFields.length > 0 ||
      missingIntegrations.length > 0
    ) {
      return {
        brokenReferences: brokenRefs,
        missingRequiredFields: missingFields,
        missingIntegrations,
      };
    }
    return null;
  };

  /**
   * Validate workflow and show issues overlay if problems found.
   * @param onProceed - Callback to run if user clicks proceed (or validation passes)
   * @param actionLabel - Label for the proceed button (default: "Run Anyway")
   * @returns true if validation passed, false if issues overlay was shown
   */
  const validateAndProceed = (
    onProceed: () => void | Promise<void>,
    actionLabel?: string
  ): boolean => {
    const issues = getWorkflowIssues();

    if (issues) {
      openOverlay(WorkflowIssuesOverlay, {
        issues,
        onGoToStep: handleGoToStep,
        onRunAnyway: onProceed,
        actionLabel,
      });
      return false;
    }

    return true;
  };

  const handleExecute = async () => {
    // Guard against concurrent executions and duplicate preflight requests.
    if (isExecuting || isPreflightingRef.current) {
      return;
    }

    if (validateAndProceed(executeWorkflow)) {
      await executeWorkflow();
    }
  };

  return {
    handleSave,
    handleExecute,
    handleCancel,
    validateAndProceed,
    handleGoToStep,
    isPreflighting,
    isAwaitingManualInput,
  };
}

// Hook for workflow state management
function useWorkflowState() {
  const [nodes, setNodes] = useAtom(nodesAtom);
  const [edges, setEdges] = useAtom(edgesAtom);
  const [isExecuting, setIsExecuting] = useAtom(isExecutingAtom);
  const [isGenerating] = useAtom(isGeneratingAtom);
  const clearWorkflow = useSetAtom(clearWorkflowAtom);
  const updateNodeData = useSetAtom(updateNodeDataAtom);
  const [currentWorkflowId] = useAtom(currentWorkflowIdAtom);
  const [workflowName, setCurrentWorkflowName] = useAtom(
    currentWorkflowNameAtom
  );
  const [workflowVisibility, setWorkflowVisibility] = useAtom(
    currentWorkflowVisibilityAtom
  );
  const [workflowPublicTags, setWorkflowPublicTags] = useAtom(
    currentWorkflowPublicTagsAtom
  );
  const isOwner = useAtomValue(isWorkflowOwnerAtom);
  const router = useRouter();
  const [isSaving, setIsSaving] = useAtom(isSavingAtom);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useAtom(
    hasUnsavedChangesAtom
  );
  const undo = useSetAtom(undoAtom);
  const redo = useSetAtom(redoAtom);
  const addNode = useSetAtom(addNodeAtom);
  const [canUndo] = useAtom(canUndoAtom);
  const [canRedo] = useAtom(canRedoAtom);
  const { data: session } = useSession();
  const setActiveTab = useSetAtom(propertiesPanelActiveTabAtom);
  const setSelectedNodeId = useSetAtom(selectedNodeAtom);
  const setSelectedExecutionId = useSetAtom(selectedExecutionIdAtom);
  const userIntegrations = useAtomValue(integrationsAtom);
  const [triggerExecute, setTriggerExecute] = useAtom(triggerExecuteAtom);
  const [currentExecutionId, setCurrentExecutionId] = useAtom(
    currentExecutionIdAtom
  );

  const [isDownloading, setIsDownloading] = useState(false);
  const [isDuplicating, setIsDuplicating] = useState(false);
  const [allWorkflows, setAllWorkflows] = useState<
    Array<{
      id: string;
      name: string;
      updatedAt: string;
      projectId?: string | null;
      tagId?: string | null;
    }>
  >([]);
  const [allProjects, setAllProjects] = useState<Project[]>([]);
  const [allTags, setAllTags] = useState<Tag[]>([]);
  // Projects and tags are shared app-wide; mirror them into the existing state
  // so everything reading `allProjects` / `allTags` keeps working unchanged.
  const { data: storeProjects } = useProjects();
  const { data: storeTags } = useTags();
  useEffect(() => {
    setAllProjects(storeProjects);
  }, [storeProjects]);
  useEffect(() => {
    setAllTags(storeTags);
  }, [storeTags]);
  const [isEnabled, setIsEnabled] = useAtom(isWorkflowEnabled);

  // v1.7 listing state
  const [isListed, setIsListed] = useAtom(currentWorkflowIsListedAtom);
  const [listedSlug, setListedSlug] = useAtom(currentWorkflowListedSlugAtom);
  const listedAt = useAtomValue(currentWorkflowListedAtAtom);
  const [inputSchema, setInputSchema] = useAtom(currentWorkflowInputSchemaAtom);
  const [outputMapping, setOutputMapping] = useAtom(
    currentWorkflowOutputMappingAtom
  );
  const [priceUsdc, setPriceUsdc] = useAtom(currentWorkflowPriceUsdcAtom);
  const [shareExecutionStatus, setShareExecutionStatus] = useAtom(
    currentWorkflowShareExecutionStatusAtom
  );

  // Load all workflows and projects on mount.
  // NAV-04: persistent toolbar mounts on every route including `/`. Skip the
  // fetches for anonymous / signed-out users so they do not see 401 spam in the
  // network log on initial load. Re-runs when the session resolves.
  useEffect(() => {
    if (!session?.user || isAnonymousUser(session.user)) {
      return;
    }
    const loadAllWorkflows = async () => {
      try {
        const workflows = await api.workflow.getAll();
        setAllWorkflows(workflows);
      } catch (error) {
        console.error("Failed to load workflows:", error);
      }
    };
    loadAllWorkflows();
  }, [session]);

  return {
    nodes,
    edges,
    isExecuting,
    setIsExecuting,
    isGenerating,
    clearWorkflow,
    updateNodeData,
    currentWorkflowId,
    workflowName,
    setCurrentWorkflowName,
    workflowVisibility,
    setWorkflowVisibility,
    workflowPublicTags, // keeperhub custom field //
    setWorkflowPublicTags, // keeperhub custom field //
    isOwner,
    router,
    isSaving,
    setIsSaving,
    hasUnsavedChanges,
    setHasUnsavedChanges,
    undo,
    redo,
    addNode,
    canUndo,
    canRedo,
    session,
    isDownloading,
    setIsDownloading,
    isDuplicating,
    setIsDuplicating,
    allWorkflows,
    setAllWorkflows,
    allProjects, // keeperhub custom field //
    setAllProjects, // keeperhub custom field //
    allTags, // keeperhub custom field //
    setAllTags, // keeperhub custom field //
    setActiveTab,
    setNodes,
    setEdges,
    setSelectedNodeId,
    setSelectedExecutionId,
    userIntegrations,
    triggerExecute,
    setTriggerExecute,
    currentExecutionId,
    setCurrentExecutionId,
    isEnabled,
    setIsEnabled,
    isListed,
    setIsListed,
    listedSlug,
    setListedSlug,
    listedAt,
    inputSchema,
    setInputSchema,
    outputMapping,
    setOutputMapping,
    priceUsdc,
    setPriceUsdc,
    shareExecutionStatus,
    setShareExecutionStatus,
  };
}

// Hook for workflow actions
function useWorkflowActions(state: ReturnType<typeof useWorkflowState>) {
  const { open: openOverlay } = useOverlay();
  const { openAuthPrompt } = useAuthPrompt();
  const pathname = usePathname();
  const {
    currentWorkflowId,
    workflowName,
    nodes,
    edges,
    updateNodeData,
    isExecuting,
    setIsExecuting,
    setIsSaving,
    hasUnsavedChanges,
    setHasUnsavedChanges,
    clearWorkflow,
    workflowVisibility,
    setWorkflowVisibility,
    workflowPublicTags, // keeperhub custom field //
    setWorkflowPublicTags, // keeperhub custom field //
    setAllWorkflows,
    allTags, // keeperhub custom field //
    setAllProjects, // keeperhub custom field //
    setAllTags, // keeperhub custom field //
    setIsDownloading,
    setIsDuplicating,
    setActiveTab,
    setNodes,
    setEdges,
    setSelectedNodeId,
    setSelectedExecutionId,
    currentExecutionId,
    setCurrentExecutionId,
    userIntegrations,
    triggerExecute,
    setTriggerExecute,
    router,
    session,
    isListed,
    setIsListed,
    listedSlug,
    setListedSlug,
    listedAt,
    inputSchema,
    setInputSchema,
    outputMapping,
    setOutputMapping,
    priceUsdc,
    setPriceUsdc,
    shareExecutionStatus,
    setShareExecutionStatus,
  } = state;

  const {
    handleSave,
    handleExecute,
    handleCancel,
    validateAndProceed,
    isPreflighting,
    isAwaitingManualInput,
  } = useWorkflowHandlers({
    currentWorkflowId,
    nodes,
    edges,
    updateNodeData,
    isExecuting,
    setIsExecuting,
    setIsSaving,
    hasUnsavedChanges,
    setHasUnsavedChanges,
    setActiveTab,
    setNodes,
    setEdges,
    setSelectedNodeId,
    setSelectedExecutionId,
    currentExecutionId,
    setCurrentExecutionId,
    userIntegrations,
  });

  // Listen for execute trigger from keyboard shortcut
  useEffect(() => {
    if (triggerExecute) {
      setTriggerExecute(false);
      handleExecute();
    }
  }, [triggerExecute, setTriggerExecute, handleExecute]);

  const handleClearWorkflow = () => {
    openOverlay(ConfirmOverlay, {
      title: "Clear Workflow",
      message:
        "Are you sure you want to clear all nodes and connections? This action cannot be undone.",
      confirmLabel: "Clear Workflow",
      confirmVariant: "destructive" as const,
      destructive: true,
      onConfirm: () => {
        clearWorkflow();
      },
    });
  };

  const handleDeleteWorkflow = (force?: boolean) => {
    const title = force ? "Delete Workflow and All Runs" : "Delete Workflow";
    const message = force
      ? `Are you sure you want to delete "${workflowName}" and all its execution history? This cannot be undone.`
      : `Are you sure you want to delete "${workflowName}"? This will permanently delete the workflow. This cannot be undone.`;
    const confirmLabel = force ? "Delete Everything" : "Delete Workflow";

    openOverlay(ConfirmOverlay, {
      title,
      message,
      confirmLabel,
      confirmVariant: "destructive" as const,
      destructive: true,
      onConfirm: async () => {
        // biome-ignore lint/style/useBlockStatements: upstream code
        if (!currentWorkflowId) return;
        try {
          await api.workflow.delete(currentWorkflowId, { force });
          toast.success("Workflow deleted successfully");
          window.location.href = "/";
        } catch (error) {
          if (
            error instanceof ApiError &&
            error.status === 409 &&
            !force
          ) {
            handleDeleteWorkflow(true);
            return;
          }
          toast.error("Failed to delete workflow. Please try again.");
        }
      },
    });
  };

  const handleDownload = async (keepConnectionIds = false) => {
    if (!currentWorkflowId) {
      toast.error("Please save the workflow before exporting");
      return;
    }

    setIsDownloading(true);

    try {
      const exportPayload = await api.workflow.download(currentWorkflowId, {
        keepConnectionIds,
      });

      const blob = new Blob([JSON.stringify(exportPayload, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const slug =
        workflowName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(
          /^-+|-+$/g,
          ""
        ) || "workflow";
      a.href = url;
      a.download = `${slug}.workflow.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      toast.success("Workflow exported");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to export workflow"
      );
    } finally {
      setIsDownloading(false);
    }
  };

  const loadWorkflows = async () => {
    try {
      const workflows = await api.workflow.getAll();
      setAllWorkflows(workflows);
    } catch (error) {
      console.error("Failed to load workflows:", error);
    }
  };

  const handleToggleVisibility = async (newVisibility: WorkflowVisibility) => {
    if (!currentWorkflowId) {
      return;
    }

    // Show Share overlay when making public
    if (newVisibility === "public") {
      openOverlay(GoLiveOverlay, {
        workflowId: currentWorkflowId,
        currentName: workflowName,
        currentVisibility: workflowVisibility,
        orgTagNames: allTags.map((t) => t.name),
        onConfirm: ({ name, publicTags }) => {
          setWorkflowVisibility("public");
          setWorkflowPublicTags(publicTags);
          if (name !== workflowName) {
            state.setCurrentWorkflowName(name);
          }
          toast.success("Workflow is now live");
        },
      });
      return;
    }

    // Switch to private immediately (no risks)
    try {
      await api.workflow.update(currentWorkflowId, {
        visibility: newVisibility,
      });
      setWorkflowVisibility(newVisibility);
      setWorkflowPublicTags([]); // keeperhub custom field //
      toast.success("Workflow is now private");
    } catch (error) {
      console.error("Failed to update visibility:", error);
      toast.error("Failed to update visibility. Please try again.");
    }
  };

  const handleEditPublicSettings = (): void => {
    if (!currentWorkflowId) {
      return;
    }
    openOverlay(GoLiveOverlay, {
      workflowId: currentWorkflowId,
      currentName: workflowName,
      currentVisibility: workflowVisibility,
      orgTagNames: allTags.map((t) => t.name),
      initialTags: workflowPublicTags,
      isEditing: true,
      onConfirm: ({ name, publicTags, visibility }) => {
        setWorkflowVisibility(visibility);
        setWorkflowPublicTags(publicTags);
        if (name !== workflowName) {
          state.setCurrentWorkflowName(name);
        }
        toast.success("Share settings updated");
      },
    });
  };

  const handleOpenListing = (): void => {
    if (!currentWorkflowId) {
      return;
    }
    openOverlay(ListingOverlay, {
      workflowId: currentWorkflowId,
      workflowName,
      nodes,
      existingIsListed: isListed,
      existingSlug: listedSlug,
      existingListedAt: listedAt,
      existingInputSchema: inputSchema,
      existingOutputMapping: outputMapping,
      existingPrice: priceUsdc,
      existingShareExecutionStatus: shareExecutionStatus,
      existingVisibility: workflowVisibility,
      onSave: (data) => {
        setIsListed(data.isListed);
        setListedSlug(data.listedSlug);
        setInputSchema(data.inputSchema);
        setOutputMapping(data.outputMapping);
        setPriceUsdc(data.priceUsdcPerCall);
        setShareExecutionStatus(data.shareExecutionStatus);
      },
    });
  };

  const updateWorkflowEnabled = async (enabled: boolean) => {
    if (!currentWorkflowId) {
      return;
    }

    try {
      await api.workflow.update(currentWorkflowId, {
        enabled,
      });
      state.setIsEnabled(enabled);
      // The sidebar picker derives its "Disabled" label from this column,
      // so it needs a refetch to drop the stale row state.
      refetchSidebar();
      toast.success(enabled ? "Workflow enabled" : "Workflow disabled");
    } catch (error) {
      console.error("Failed to update enabled state:", error);
      toast.error("Failed to update workflow state. Please try again.");
    }
  };

  const handleToggleEnabled = async (newEnabled: boolean) => {
    if (!currentWorkflowId) {
      return;
    }

    // When disabling, update directly without validation
    if (!newEnabled) {
      await updateWorkflowEnabled(false);
      return;
    }

    // When enabling, check if user is logged in (not anonymous)
    if (isAnonymousUser(session?.user)) {
      toast.error("Please sign in to activate your workflow");
      return;
    }

    // When enabling, validate first
    if (
      validateAndProceed(() => updateWorkflowEnabled(true), "Enable Anyway")
    ) {
      await updateWorkflowEnabled(true);
    }
  };

  const handleUseTemplate = async () => {
    const isAnon = !session?.user || isAnonymousUser(session.user);

    // HUB-03 / HUB-06: anonymous + auto-anonymous users go through the
    // auth modal. The pending_template cookie carries the workflowId
    // across the OAuth round-trip; PendingTemplateRunner picks it up
    // post-callback and fires the duplicate exactly once.
    if (isAnon) {
      if (!currentWorkflowId) {
        toast.error("Cannot use template: workflow ID missing");
        return;
      }
      try {
        await fetch("/api/auth/template-intent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workflowId: currentWorkflowId }),
        });
      } catch (err) {
        console.error("[UseTemplate] Failed to set intent cookie:", err);
        // Fall through and open the modal anyway — user retries on return.
      }
      openAuthPrompt({ action: "use-template", redirectTo: pathname });
      return;
    }

    // Signed-in real (non-owner) user — existing duplicate flow.
    if (!currentWorkflowId) {
      return;
    }
    setIsDuplicating(true);
    try {
      const newWorkflow = await api.workflow.duplicate(currentWorkflowId);
      refetchSidebar({ workflowCreated: true });
      toast.success("Template ready in your workflows");
      toastStepsNeedingSender(newWorkflow);
      router.push(`/workflows/${newWorkflow.id}`);
    } catch (error) {
      console.error("Failed to duplicate workflow:", error);
      toast.error(
        workflowSaveErrorMessage(
          error,
          "Failed to duplicate workflow. Please try again."
        ),
        DUPLICATE_ERROR_TOAST
      );
    } finally {
      setIsDuplicating(false);
    }
  };

  return {
    handleSave,
    handleExecute,
    handleCancel,
    isPreflighting,
    isAwaitingManualInput,
    handleClearWorkflow,
    handleDeleteWorkflow,
    handleDownload,
    loadWorkflows,
    handleToggleVisibility,
    handleEditPublicSettings, // keeperhub custom field //
    handleToggleEnabled,
    handleUseTemplate,
    handleOpenListing, // keeperhub custom field //
  };
}

// Toolbar Actions Component - handles add step, undo/redo, save, and run buttons
function ToolbarActions({
  workflowId,
  state,
  actions,
}: {
  workflowId?: string;
  state: ReturnType<typeof useWorkflowState>;
  actions: ReturnType<typeof useWorkflowActions>;
}) {
  const { open: openOverlay, push } = useOverlay();
  const [selectedNodeId] = useAtom(selectedNodeAtom);
  const [selectedEdgeId] = useAtom(selectedEdgeAtom);
  const [nodes] = useAtom(nodesAtom);
  const [edges] = useAtom(edgesAtom);
  const deleteNode = useSetAtom(deleteNodeAtom);
  const deleteEdge = useSetAtom(deleteEdgeAtom);
  const { screenToFlowPosition } = useReactFlow();

  const selectedNode = nodes.find((node) => node.id === selectedNodeId);
  const selectedEdge = edges.find((edge) => edge.id === selectedEdgeId);
  const hasSelection = selectedNode || selectedEdge;

  // The Configuration sheet's Enable switch runs this toolbar's toggle (its
  // validation, sign-in prompt and API call) as it is at that moment.
  const setEnableToggle = useSetAtom(workflowEnableToggleAtom);
  const toggleEnabledRef = useRef(actions.handleToggleEnabled);
  useEffect(() => {
    toggleEnabledRef.current = actions.handleToggleEnabled;
  });
  useEffect(() => {
    setEnableToggle({
      toggle: (enabled: boolean) => toggleEnabledRef.current(enabled),
    });
    return () => setEnableToggle(null);
  }, [setEnableToggle]);

  // Hide owner-only toolbar actions (Run, Save, Edit, Settings) only for
  // non-owners. Shared-link viewers of public/unlisted workflows still see
  // the workflow exactly as the owner does (read-only canvas + the same
  // visual chrome); the per-action buttons that mutate the workflow are
  // already gated by ownership elsewhere.
  const isPreviewContext = !state.isOwner;
  if (workflowId && isPreviewContext) {
    return null;
  }

  if (!workflowId) {
    return null;
  }

  const handleDeleteConfirm = () => {
    const isNode = Boolean(selectedNodeId);
    const itemType = isNode ? "Node" : "Connection";

    push(ConfirmOverlay, {
      title: `Delete ${itemType}`,
      message: `Are you sure you want to delete this ${itemType.toLowerCase()}? This action cannot be undone.`,
      confirmLabel: "Delete",
      confirmVariant: "destructive" as const,
      onConfirm: () => {
        if (selectedNodeId) {
          deleteNode(selectedNodeId);
        } else if (selectedEdgeId) {
          deleteEdge(selectedEdgeId);
        }
      },
    });
  };

  const handleAddStep = () => {
    // Get the ReactFlow wrapper (the visible canvas container)
    const flowWrapper = document.querySelector(".react-flow");
    if (!flowWrapper) {
      return;
    }

    const rect = flowWrapper.getBoundingClientRect();
    // Calculate center in absolute screen coordinates
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;

    // Convert to flow coordinates
    const position = screenToFlowPosition({ x: centerX, y: centerY });

    // Adjust for node dimensions to center it properly
    position.x -= STEP_SIZE / 2;
    position.y -= STEP_SIZE / 2;

    // Check if there's already a node at this position
    const offset = 20; // Offset distance in pixels
    const threshold = 20; // How close nodes need to be to be considered overlapping

    const finalPosition = { ...position };
    let hasOverlap = true;
    let attempts = 0;
    const maxAttempts = 20; // Prevent infinite loop

    while (hasOverlap && attempts < maxAttempts) {
      hasOverlap = state.nodes.some((node) => {
        const dx = Math.abs(node.position.x - finalPosition.x);
        const dy = Math.abs(node.position.y - finalPosition.y);
        return dx < threshold && dy < threshold;
      });

      if (hasOverlap) {
        // Offset diagonally down-right
        finalPosition.x += offset;
        finalPosition.y += offset;
        attempts += 1;
      }
    }

    // Create new action node
    const newNode: WorkflowNode = {
      id: nanoid(),
      type: "action",
      position: finalPosition,
      data: {
        label: "",
        description: "",
        type: "action",
        config: {},
        status: "idle",
      },
    };

    state.addNode(newNode);
    state.setSelectedNodeId(newNode.id);
    state.setActiveTab("properties");
  };

  const triggerType = state.nodes.find((node) => node?.data?.type === "trigger")
    ?.data?.config?.triggerType as WorkflowTriggerEnum;

  const shouldDisplayEnableWorkflowSwitch = shouldShowEnableSwitch(triggerType);

  return (
    // In the header from md up (its buttons sit in the header's row); on
    // phones a bar floating at the bottom of the canvas, with Run at its end.
    // Below xs the bar takes 4px more on each side and Run shows its icon
    // alone, so a selection's Delete still fits at 320px.
    <div
      className="flex items-center gap-1 max-md:fixed max-md:right-[max(1rem,env(safe-area-inset-right))] max-md:bottom-[max(1rem,env(safe-area-inset-bottom))] max-md:left-[max(1rem,env(safe-area-inset-left))] max-md:rounded-lg max-md:border max-md:bg-background max-md:p-2 max-md:shadow-lg max-xs:right-3 max-xs:left-3 max-xs:px-1.5 wallet:gap-2 md:contents"
      data-editor-toolbar=""
      data-testid="workflow-actions"
    >
      {/* Configuration, and Delete when something is selected - below lg */}
      <Button
        className="border hover:bg-black/5 lg:hidden dark:hover:bg-white/5"
        onClick={() =>
          openOverlay(ConfigurationOverlay, {}, CONFIGURATION_OVERLAY_OPTIONS)
        }
        size="icon"
        title="Configuration"
        variant="secondary"
      >
        <Settings2 className="size-4" />
      </Button>
      {hasSelection && (
        <Button
          className="border hover:bg-black/5 lg:hidden dark:hover:bg-white/5"
          onClick={handleDeleteConfirm}
          size="icon"
          title="Delete"
          variant="secondary"
        >
          <Trash2 className="size-4" />
        </Button>
      )}

      {/* Save/Download - one group from lg, with the saving note */}
      <div className="contents lg:flex lg:items-center lg:gap-2">
        {state.isSaving && !isAnonymousUser(state.session?.user) && (
          <span className="hidden items-center gap-1 text-muted-foreground text-xs lg:flex">
            <Loader2 className="size-3 animate-spin" />
            Saving...
          </span>
        )}
        <SaveButton handleSave={actions.handleSave} state={state} />
        <DownloadButton actions={actions} state={state} />
      </div>

      {/* Visibility Toggle */}
      <VisibilityButton actions={actions} state={state} />

      {/* Listing Button */}
      <ListingButton actions={actions} state={state} />

      <div className="flex shrink-0 items-center gap-1 max-md:ml-auto wallet:gap-2">
        {shouldDisplayEnableWorkflowSwitch && (
          <EnableWorkflowSwitch
            enabled={state.isEnabled}
            hasSelection={Boolean(hasSelection)}
            onToggle={actions.handleToggleEnabled}
          />
        )}
        <RunButtonGroup
          actions={actions}
          iconOnlyBelow={runIconOnlyBelow(
            shouldDisplayEnableWorkflowSwitch,
            Boolean(hasSelection)
          )}
          state={state}
        />
      </div>
    </div>
  );
}

// The workflow's Enable switch. From lg the 98px pill with its word; below lg
// a compact switch beside Run, with a 44px square tap area. It hides where it
// has no room (below xs, and in the 768-1023px header beside a selection's
// Delete below switch-row); the Configuration sheet has it there instead
// (WorkflowEnabledRow), on the same conditions.
function EnableWorkflowSwitch({
  enabled,
  hasSelection,
  onToggle,
}: {
  enabled: boolean;
  hasSelection: boolean;
  onToggle: (enabled: boolean) => Promise<void>;
}): React.ReactElement {
  const label = enabled ? "Disable workflow" : "Enable workflow";
  return (
    <button
      aria-checked={enabled}
      aria-label={label}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background max-xs:hidden max-lg:before:absolute max-lg:before:-inset-x-0.5 max-lg:before:-inset-y-3 lg:h-8 lg:w-24.5",
        enabled ? "bg-keeperhub-green" : "bg-input",
        hasSelection && "tablet-width:max-switch-row:hidden"
      )}
      onClick={() => onToggle(!enabled)}
      role="switch"
      title={label}
      type="button"
    >
      <span
        className={cn(
          "pointer-events-none absolute inset-0 hidden items-center justify-start pr-2 pl-3 font-medium text-background text-sm transition-opacity lg:flex",
          enabled ? "opacity-100" : "opacity-0"
        )}
      >
        Disable
      </span>
      <span
        className={cn(
          "pointer-events-none absolute inset-0 hidden items-center justify-end pr-3 pl-2 font-medium text-foreground text-sm transition-opacity lg:flex",
          enabled ? "opacity-0" : "opacity-100"
        )}
      >
        Enable
      </span>
      <span
        className={cn(
          "pointer-events-none block size-5 rounded-full bg-background shadow-lg ring-0 transition-transform lg:size-6",
          enabled ? "translate-x-5 lg:translate-x-16.5" : "lg:translate-x-0.5"
        )}
      />
    </button>
  );
}

// Save Button Component
function SaveButton({
  state,
  handleSave,
}: {
  state: ReturnType<typeof useWorkflowState>;
  handleSave: () => Promise<void>;
}) {
  const isAnonymous = isAnonymousUser(state.session?.user);
  const extraUnsaved = useAtomValue(extraUnsavedAtom);
  const disabled =
    isAnonymous ||
    !state.currentWorkflowId ||
    state.isGenerating ||
    state.isSaving;

  const button = (
    <Button
      className="relative border hover:bg-black/5 disabled:opacity-100 dark:hover:bg-white/5 disabled:[&>svg]:text-muted-foreground"
      disabled={disabled}
      onClick={handleSave}
      size="icon"
      title={
        isAnonymous
          ? "Sign in to save workflows"
          : state.isSaving
            ? "Saving..."
            : "Save workflow"
      }
      variant="secondary"
    >
      <Save className="size-4" />
      {(state.hasUnsavedChanges || extraUnsaved) &&
        !state.isSaving &&
        !isAnonymous && (
          <div
            className="absolute top-1.5 right-1.5 size-2 rounded-full bg-primary"
            data-testid="workflow-unsaved-dot"
          />
        )}
    </Button>
  );

  if (isAnonymous) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-block">{button}</span>
        </TooltipTrigger>
        <TooltipContent>Sign in to save workflows</TooltipContent>
      </Tooltip>
    );
  }

  return button;
}

// Download Button Component
function DownloadButton({
  state,
  actions,
}: {
  state: ReturnType<typeof useWorkflowState>;
  actions: ReturnType<typeof useWorkflowActions>;
}) {
  const [ioOpen, setIoOpen] = useState(false);

  return (
    <>
      <Button
        className="border hover:bg-black/5 disabled:opacity-100 dark:hover:bg-white/5 disabled:[&>svg]:text-muted-foreground"
        disabled={
          state.isDownloading ||
          state.nodes.length === 0 ||
          state.isGenerating ||
          !state.currentWorkflowId
        }
        onClick={() => setIoOpen(true)}
        size="icon"
        title={
          state.isDownloading ? "Exporting..." : "Export workflow as JSON"
        }
        variant="secondary"
      >
        {state.isDownloading ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <Download className="size-4" />
        )}
      </Button>
      <WorkflowIOOverlay
        isDownloading={state.isDownloading}
        onExport={(options) =>
          actions.handleDownload(options.keepConnectionIds)
        }
        onOpenChange={setIoOpen}
        open={ioOpen}
      />
    </>
  );
}

// Visibility Button Component
function VisibilityButton({
  state,
  actions,
}: {
  state: ReturnType<typeof useWorkflowState>;
  actions: ReturnType<typeof useWorkflowActions>;
}) {
  const visibility = state.workflowVisibility;
  const isUnlisted = visibility === "unlisted";
  const isPublic = visibility === "public";
  const isShared = isUnlisted || isPublic;

  let icon: React.ReactNode;
  let tooltip: string;
  if (isPublic) {
    icon = <Globe className="size-4" />;
    tooltip = "Listed on Hub";
  } else if (isUnlisted) {
    icon = <Link2 className="size-4" />;
    tooltip = "Anyone with the link";
  } else {
    icon = <Lock className="size-4" />;
    tooltip = "Private workflow";
  }

  return (
    <Button
      className={
        isShared
          ? "border border-keeperhub-green/20 text-keeperhub-green hover:bg-keeperhub-green/10"
          : "border hover:bg-black/5 dark:hover:bg-white/5"
      }
      disabled={!state.currentWorkflowId || state.isGenerating}
      onClick={() => actions.handleEditPublicSettings()}
      size="icon"
      title={tooltip}
      variant="secondary"
    >
      {icon}
    </Button>
  );
}

// Listing Button Component
function ListingButton({
  state,
  actions,
}: {
  state: ReturnType<typeof useWorkflowState>;
  actions: ReturnType<typeof useWorkflowActions>;
}) {
  return (
    <div className="relative">
      <Button
        className={
          state.isListed
            ? "border border-keeperhub-green/20 text-keeperhub-green hover:bg-keeperhub-green/10"
            : "border hover:bg-black/5 dark:hover:bg-white/5"
        }
        disabled={!state.currentWorkflowId || state.isGenerating}
        onClick={() => actions.handleOpenListing()}
        size="icon"
        title="List on agent marketplace"
        variant="secondary"
      >
        <Store className="size-4" />
      </Button>
      {state.isListed && (
        <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-[var(--ds-green-accent)]" />
      )}
    </div>
  );
}

// Run Button Group Component
// On a phone Run gives up its label (it stays its name) below a width that
// depends on what shares the bar with it: below xs, below run-label beside
// the Enable switch, and below sm beside the switch and a selection's
// Delete. Its longer in-progress labels (Waiting..., Checking...) show only
// from lg: below it the bar and the 768-1023px header have no room for them.
const RUN_ICON_ONLY = {
  xs: { button: "max-xs:min-w-9 max-xs:px-0", label: "max-xs:sr-only" },
  withSwitch: {
    button: "max-run-label:min-w-9 max-run-label:px-0",
    label: "max-run-label:sr-only",
  },
  withSwitchAndDelete: {
    button: "max-sm:min-w-9 max-sm:px-0",
    label: "max-sm:sr-only",
  },
} as const;

type RunIconOnlyBelow = keyof typeof RUN_ICON_ONLY;

function runIconOnlyBelow(
  hasEnableSwitch: boolean,
  hasSelection: boolean
): RunIconOnlyBelow {
  if (!hasEnableSwitch) {
    return "xs";
  }
  return hasSelection ? "withSwitchAndDelete" : "withSwitch";
}

// The editor's filled green buttons (Run, Use template).
const GREEN_BUTTON_CLASSES =
  "bg-keeperhub-green hover:bg-keeperhub-green-dark disabled:opacity-70";

function RunButtonGroup({
  state,
  actions,
  iconOnlyBelow = "xs",
}: {
  state: ReturnType<typeof useWorkflowState>;
  actions: ReturnType<typeof useWorkflowActions>;
  iconOnlyBelow?: RunIconOnlyBelow;
}) {
  const iconOnly = RUN_ICON_ONLY[iconOnlyBelow];
  const triggerType = state.nodes.find((node) => node.data.type === "trigger")
    ?.data.config?.triggerType;

  const isNonManualTrigger =
    triggerType === WorkflowTriggerEnum.PYTH_PRICE ||
    triggerType === WorkflowTriggerEnum.EVENT ||
    triggerType === WorkflowTriggerEnum.BLOCK ||
    triggerType === WorkflowTriggerEnum.TEMPO_PAYMENT;

  const disabled =
    state.isExecuting ||
    actions.isPreflighting ||
    state.nodes.length === 0 ||
    state.isGenerating ||
    isNonManualTrigger;

  // Show Stop button while executing
  if (state.isExecuting) {
    return (
      <Button
        className={cn(
          "min-w-20 bg-destructive text-white hover:bg-destructive/90",
          iconOnly.button
        )}
        onClick={() => actions.handleCancel()}
        title="Stop Execution"
      >
        <div className="flex items-center gap-2">
          <Square className="size-3.5 fill-current" />
          <span className={iconOnly.label}>Stop</span>
        </div>
      </Button>
    );
  }

  const button = (
    <Button
      className={cn(
        GREEN_BUTTON_CLASSES,
        "min-w-20 disabled:[&>svg]:text-muted-foreground",
        iconOnly.button
      )}
      data-tour="workflow-run"
      disabled={disabled}
      onClick={() => actions.handleExecute()}
      title={
        actions.isAwaitingManualInput
          ? "Waiting for Input"
          : actions.isPreflighting
            ? "Checking Workflow"
            : "Run Workflow"
      }
    >
      <div className="flex items-center gap-2">
        {actions.isAwaitingManualInput ? (
          <>
            {/* The prompt owns the guards, so this state sits inside
                isPreflighting and outlasts the check itself. Nothing is being
                checked while the author is typing, so it does not spin. */}
            <TextCursorInput className="size-4" />
            <span className={cn("max-lg:sr-only", iconOnly.label)}>
              Waiting...
            </span>
          </>
        ) : actions.isPreflighting ? (
          <>
            <Loader2 className="size-4 animate-spin" />
            <span className={cn("max-lg:sr-only", iconOnly.label)}>
              Checking...
            </span>
          </>
        ) : (
          <>
            <Play className="size-4" />
            <span className={iconOnly.label}>Run</span>
          </>
        )}
      </div>
    </Button>
  );

  if (isNonManualTrigger) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            {/* inline block to prevent tooltip from being cut off when the button is disabled */}
            <span className="inline-block">{button}</span>
          </TooltipTrigger>
          <TooltipContent align="center" side="bottom">
            {`Manual runs are not available for Workflows with ${triggerType} trigger`}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return button;
}

const READ_ONLY_BADGE_CLASS =
  "border-2 border-[var(--color-text-accent)]/60 bg-[var(--color-bg-accent)]/10 font-semibold text-[var(--color-text-accent)] text-xs uppercase tracking-wider backdrop-blur-sm dark:border-[var(--color-text-accent)]/50 dark:bg-transparent";

// Neutral (unlike the viewer's badge), so the green button stays the one
// accent. An org viewer sees Read only instead, with the reason on hover.
function PreviewBadge({
  className,
  viewOnly,
}: {
  className?: string;
  viewOnly: boolean;
}): React.ReactElement {
  return (
    <Badge
      className={cn(
        "border-border bg-transparent font-semibold text-foreground/80 text-xs uppercase tracking-wider",
        className
      )}
      title={viewOnly ? VIEWER_DISABLED_REASON : undefined}
      variant="outline"
    >
      {viewOnly && <Eye aria-hidden="true" />}
      {viewOnly ? READ_ONLY_LABEL : PREVIEW_LABEL}
    </Badge>
  );
}

// A viewer's badge shows at every width: the icon alone below lg, with its label from lg.
function ViewOnlyBadge() {
  return (
    <Badge
      className={cn(READ_ONLY_BADGE_CLASS, "shrink-0")}
      data-testid="workflow-read-only-badge"
      title={VIEWER_DISABLED_REASON}
      variant="outline"
    >
      <Eye aria-hidden="true" />
      <span className="max-lg:sr-only">{READ_ONLY_LABEL}</span>
    </Badge>
  );
}

// What the free canvas has room for: nothing (the header takes the button
// and the read-only badge), the button alone (the header takes the badge),
// or both. The widths: the card's button, then its badge too, with padding.
type BarFit = "none" | "button" | "full";
const BUTTON_FITS_REM = 9.5;
const BADGE_FITS_REM = 15.5;
// The card lifts the zoom controls and toasts that come this close to it.
const LIFT_GAP_PX = 16;

type BarLifts = { controls: boolean; toasts: boolean };
const NO_LIFTS: BarLifts = { controls: false, toasts: false };

// Whether the element's horizontal span comes within LIFT_GAP_PX of rect's.
function nearSideways(rect: DOMRect, element: Element | null): boolean {
  if (!element) {
    return false;
  }
  const other = element.getBoundingClientRect();
  return (
    rect.left < other.right + LIFT_GAP_PX &&
    other.left < rect.right + LIFT_GAP_PX
  );
}

function UseTemplateButton({
  className,
  isUsingTemplate,
  onUseTemplate,
  ref,
  viewOnly,
}: {
  className?: string;
  isUsingTemplate: boolean;
  onUseTemplate: () => void;
  ref: Ref<HTMLButtonElement>;
  // True for org viewers: a template lands in the active org, which they cannot change.
  viewOnly: boolean;
}): React.ReactElement {
  return (
    <ViewOnlyTooltip className={cn("shrink-0", className)} isViewer={viewOnly}>
      <Button
        aria-busy={isUsingTemplate}
        aria-label={USE_TEMPLATE_LABEL}
        className={cn(
          GREEN_BUTTON_CLASSES,
          // Dimmed like the app's other view-only controls.
          viewOnly && "disabled:opacity-50",
          "shrink-0 focus-visible:hub-focus-ring focus-visible:ring-offset-background",
          !viewOnly && className
        )}
        data-analytics="template_use_clicked"
        disabled={viewOnly || isUsingTemplate}
        onClick={onUseTemplate}
        ref={ref}
      >
        {isUsingTemplate ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <Copy className="size-4" />
        )}
        {isUsingTemplate ? USE_TEMPLATE_IMPORTING : USE_TEMPLATE_TEXT}
      </Button>
    </ViewOnlyTooltip>
  );
}

// Use template for a public workflow you do not own (HUB-01, HUB-02), across
// the bottom of the free canvas. It measures that canvas and tells the
// toolbar what fits (the toolbar puts the rest in the header); its card
// steps its text down as the canvas narrows, and it lifts the zoom controls
// and toasts only where they come near the card.
function UseTemplateBar({
  badge,
  button,
  fit,
  onFitChange,
  viewOnly,
}: {
  badge: React.ReactNode;
  button: React.ReactNode;
  fit: BarFit;
  onFitChange: (fit: BarFit) => void;
  // An org viewer cannot copy into the org: the wide hint says why.
  viewOnly: boolean;
}): React.ReactElement {
  const rightPanelWidth = useAtomValue(rightPanelWidthAtom);
  const [track, setTrack] = useState<HTMLDivElement | null>(null);
  const [card, setCard] = useState<HTMLDivElement | null>(null);
  const [lifts, setLifts] = useState<BarLifts>(NO_LIFTS);
  // Measured again when toasts first show: the toaster mounts with them.
  // The lift outlives the last toast, so its exit stays clear of the card.
  const toastsUp = useSonner().toasts.length > 0;
  // Before paint, so the first frame is right; then on every resize, acting
  // only on a change.
  useLayoutEffect(() => {
    const bar = track;
    if (!bar) {
      return;
    }
    let reported = fit;
    let controls: HTMLElement | null = null;
    let watched: Element[] = [];
    const update = (): void => {
      // The bar's rem offsets and padding resize it when the root font
      // changes, so a fresh read here sees that too.
      const remPx =
        Number.parseFloat(
          getComputedStyle(document.documentElement).fontSize
        ) || 16;
      const width = bar.clientWidth;
      let fits: BarFit = "none";
      if (width >= BADGE_FITS_REM * remPx) {
        fits = "full";
      } else if (width >= BUTTON_FITS_REM * remPx) {
        fits = "button";
      }
      if (fits !== fit) {
        if (fits !== reported) {
          reported = fits;
          onFitChange(fits);
        }
        return;
      }
      // The zoom controls mount with the canvas, maybe after the bar. Also
      // watch the box they sit in: the right panel resizes it over 300ms,
      // moving them without resizing them.
      const found = document.querySelector<HTMLElement>(
        ".workflow-controls-panel"
      );
      if (found !== controls) {
        for (const element of watched) {
          observer.unobserve(element);
        }
        watched = [found, found?.offsetParent].filter(
          (element): element is Element => element instanceof Element
        );
        for (const element of watched) {
          observer.observe(element);
        }
        controls = found;
      }
      const rect = card?.getBoundingClientRect();
      const next: BarLifts = rect
        ? {
            controls: nearSideways(rect, controls),
            toasts: nearSideways(
              rect,
              document.querySelector("[data-sonner-toaster]")
            ),
          }
        : NO_LIFTS;
      // Same lifts: React bails out without rendering.
      setLifts((now) =>
        now.controls === next.controls && now.toasts === next.toasts
          ? now
          : next
      );
    };
    const observer = new ResizeObserver(update);
    update();
    observer.observe(bar);
    if (card) {
      observer.observe(card);
    }
    return () => observer.disconnect();
  }, [track, card, fit, onFitChange, toastsUp]);
  return (
    <div
      className="pointer-events-none fixed right-[max(1rem,env(safe-area-inset-right))] bottom-[max(1rem,env(safe-area-inset-bottom))] left-[max(1rem,env(safe-area-inset-left))] flex max-xs:right-3 max-xs:left-3 md:right-(--use-template-right) md:left-(--nav-content-offset,var(--nav-sidebar-width,60px)) md:px-4 md:motion-safe:transition-[left,right] md:motion-safe:duration-200 md:motion-safe:ease-out"
      data-lifts-controls={lifts.controls || undefined}
      data-lifts-toasts={lifts.toasts || undefined}
      data-testid="use-template-bar"
      style={
        { "--use-template-right": rightPanelWidth ?? "0px" } as CSSProperties
      }
    >
      <div
        className="@container flex w-full min-w-0 justify-center"
        ref={setTrack}
      >
        {fit !== "none" && (
          <div
            className="pointer-events-auto flex min-w-0 max-w-full items-center gap-2.5 rounded-lg border bg-background py-2 pr-2 pl-3 shadow-lg max-md:w-full"
            data-testid="use-template-card"
            ref={setCard}
          >
            {badge}
            <p
              className={cn(
                "hidden min-w-0 flex-1 truncate text-foreground/80 text-sm leading-4 md:flex-none",
                viewOnly ? "@min-[36rem]:block" : "@min-[24.5rem]:block"
              )}
            >
              {!viewOnly && (
                <span className="@min-[36rem]:hidden">
                  Copy to edit and run
                </span>
              )}
              <span className="hidden @min-[36rem]:inline">
                {viewOnly
                  ? VIEWER_DISABLED_REASON
                  : "Read-only. Make your own copy to edit and run it."}
              </span>
            </p>
            {button}
          </div>
        )}
      </div>
    </div>
  );
}

export const WorkflowToolbar = ({
  workflowId,
  persistent = false,
}: WorkflowToolbarProps) => {
  const state = useWorkflowState();
  const actions = useWorkflowActions(state);
  // Template use creates a workflow in the active org, which a viewer cannot.
  // Signed-out visitors have no role yet may still use one, so gate on viewer only.
  const { isViewer } = useOrgAccess();
  const isWorkflowViewer = useAtomValue(isWorkflowViewerAtom);
  const workflowDeletedAt = useAtomValue(workflowDeletedAtAtom);
  // The phone menu's button, where the org switcher hands focus when it is
  // hidden (below xs).
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  // No org active and opening one failed, or the active one could not be
  // loaded: the switcher, which offers to try again, shows in a 768-1023px
  // window with a mouse too, which otherwise has none.
  const switcherOffering = useSwitcherOffering();

  // Use prop if provided, otherwise fall back to atom value
  const effectiveWorkflowId =
    workflowId ?? state.currentWorkflowId ?? undefined;

  const pathname = usePathname();
  const isWorkflowRoute = pathname.startsWith("/workflows/");

  // NAV-04 / NAV-05: do not mount OrgSwitcher for anonymous or signed-out users.
  // The hooks inside OrgSwitcher (better-auth `useActiveOrganization`,
  // `useOrganizations`) auto-fire protected fetches before any internal
  // null-render can short-circuit them, so the only way to keep the network
  // log clean on initial load is to skip mounting entirely.
  const showOrgSwitcher =
    !!state.session?.user && !isAnonymousUser(state.session.user);

  // If persistent mode, use fixed positioning
  const containerClassName = persistent
    ? // The side padding clears a notch on a phone turned sideways (the
      // viewport is viewport-fit=cover).
      "pointer-events-auto fixed top-[var(--app-banner-height,0px)] right-0 left-0 z-50 flex items-center justify-between border-b bg-background py-3 phone-ui:gap-2 pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))]"
    : "";

  const leftSectionClassName = persistent
    ? "flex items-center gap-2"
    : "flex flex-col gap-2 rounded-none border-none bg-transparent p-0 lg:flex-row lg:items-center";

  // globals.css gives every element min-width: 0, so in a crowded header
  // each flex item would shrink below its content. From md the right side
  // is never squeezed: at 768-1023px the left side, and the org switcher in
  // it, gives way instead; from lg the logo and the switcher are shrink-0
  // too, so only the workflow's name (truncating, at most 192px) makes room,
  // and the right side stays 8px clear of it.
  const rightSectionClassName = persistent
    ? "flex items-center gap-2 md:shrink-0 lg:ml-2"
    : "pointer-events-auto absolute top-4 right-4 z-10";

  const rightContentClassName = persistent
    ? "flex items-center gap-2"
    : "flex flex-col-reverse items-end gap-2 lg:flex-row lg:items-center";

  const offersTemplate =
    isWorkflowRoute &&
    Boolean(effectiveWorkflowId) &&
    !state.isOwner &&
    !isWorkflowViewer &&
    !workflowDeletedAt &&
    state.workflowVisibility === "public";
  // A read-only member of the workflow's org: a badge, never Use template.
  const showsViewOnlyBadge =
    isWorkflowRoute && Boolean(effectiveWorkflowId) && isWorkflowViewer;
  // One Use template button and one read-only badge, each in the bar's card
  // or, where the free canvas has no room for it, in the header.
  const [barFit, setBarFit] = useState<BarFit>("full");
  const useTemplateRef = useRef<HTMLButtonElement | null>(null);
  const refocusUseTemplate = useRef(false);
  const onBarFitChange = useCallback(
    (fit: BarFit): void => {
      // Moving between bar and header remounts the button: focus goes with
      // it if it had it.
      const moves = (fit === "none") !== (barFit === "none");
      refocusUseTemplate.current =
        moves &&
        useTemplateRef.current !== null &&
        useTemplateRef.current === document.activeElement;
      setBarFit(fit);
    },
    [barFit]
  );
  const setUseTemplateButton = useCallback(
    (button: HTMLButtonElement | null): void => {
      useTemplateRef.current = button;
      if (button && refocusUseTemplate.current) {
        refocusUseTemplate.current = false;
        button.focus();
      }
    },
    []
  );
  const buttonInBar = barFit !== "none";
  const badgeInBar = barFit === "full";
  const useTemplateButton = offersTemplate && (
    <UseTemplateButton
      className={buttonInBar ? "ml-auto" : undefined}
      isUsingTemplate={state.isDuplicating}
      onUseTemplate={actions.handleUseTemplate}
      ref={setUseTemplateButton}
      viewOnly={isViewer}
    />
  );
  const useTemplateBar = offersTemplate && (
    <UseTemplateBar
      badge={
        badgeInBar && <PreviewBadge className="shrink-0" viewOnly={isViewer} />
      }
      button={buttonInBar && useTemplateButton}
      fit={barFit}
      onFitChange={onBarFitChange}
      viewOnly={isViewer}
    />
  );
  // Phones (below md) never had the badge in their crowded header.
  const headerUseTemplate = offersTemplate && !badgeInBar && (
    <>
      <PreviewBadge className="shrink-0 max-md:hidden" viewOnly={isViewer} />
      {!buttonInBar && useTemplateButton}
    </>
  );

  if (persistent) {
    return (
      <div className={containerClassName}>
        <VersionPreviewBanner />
        {/* Left side: Nav (phones) + Logo + Menu + Org Switcher */}
        <div className={leftSectionClassName} data-testid="header-left">
          <MobileNav triggerRef={menuButtonRef} />
          {(() => {
            const CustomLogo = getCustomLogo();
            return CustomLogo ? (
              // On phones a 26px-wide tap area around the 18px mark, without
              // moving anything.
              <a className="max-md:-mx-1 max-md:px-1 lg:shrink-0" href="/">
                {/* Only as wide as the mark on phones, where the header is
                    short of room; the square box from md up. */}
                <CustomLogo className="h-7 w-4.5 shrink-0 md:w-7" />
              </a>
            ) : null;
          })()}
          {/* Phones and touch tablets (below lg) get the switcher, except
              below 375px, where it is in the nav drawer instead; a
              768-1023px window with a mouse has the sidebar and the avatar
              menu's organization item instead (but for a failed open). From
              sm a crowded header squeezes this wrapper, never under 76px,
              and the switcher with it. */}
          {showOrgSwitcher && (
            <div
              className={cn(
                "flex max-xs:hidden sm:ml-2 sm:max-lg:min-w-19 lg:block lg:shrink-0",
                !switcherOffering && "mouse-tablet:hidden"
              )}
            >
              <OrgSwitcher focusFallback={menuButtonRef} />
            </div>
          )}
          {/* The workflow's name from lg, 16px (the gap and an ml-2) after
              the logo and switcher. */}
          {isWorkflowRoute && state.currentWorkflowId && (
            <span className="hidden max-w-48 truncate font-medium text-foreground text-sm lg:ml-2 lg:inline-block">
              {state.workflowName}
            </span>
          )}
          {showsViewOnlyBadge && <ViewOnlyBadge />}
        </div>

        {/* Right side: Actions + User Menu */}
        <div className={rightSectionClassName} data-testid="header-right">
          <div className={rightContentClassName}>
            {isWorkflowRoute && (
              <ToolbarActions
                actions={actions}
                state={state}
                workflowId={effectiveWorkflowId}
              />
            )}
            {headerUseTemplate}
            <div className="flex items-center gap-2">
              <WalletToolbarButton />
              <UserMenu />
            </div>
          </div>
        </div>
        {useTemplateBar}
      </div>
    );
  }

  // Original non-persistent layout for workflow canvas
  return (
    <>
      <Panel
        className="flex flex-col gap-2 rounded-none border-none bg-transparent p-0 lg:flex-row lg:items-center"
        position="top-left"
      >
        <div className="flex items-center gap-2">
          {(() => {
            const CustomLogo = getCustomLogo();
            return CustomLogo ? (
              <a href="/">
                <CustomLogo className="size-7 shrink-0" />
              </a>
            ) : null;
          })()}
          {showOrgSwitcher && (
            <div className="hidden ml-2 lg:block">
              <OrgSwitcher />
            </div>
          )}
          {showsViewOnlyBadge && <ViewOnlyBadge />}
        </div>
      </Panel>

      <div className="pointer-events-auto absolute top-4 right-4 z-10">
        <div className="flex flex-col-reverse items-end gap-2 lg:flex-row lg:items-center">
          {isWorkflowRoute && (
            <ToolbarActions
              actions={actions}
              state={state}
              workflowId={effectiveWorkflowId}
            />
          )}
          {headerUseTemplate}
          <div className="flex items-center gap-2">
            <UserMenu />
          </div>
        </div>
      </div>
      {useTemplateBar}
    </>
  );
};
