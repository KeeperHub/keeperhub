"use client";

import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { ChevronLeft, ChevronRight, Globe, Plus } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  type CSSProperties,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ViewOnlyTooltip } from "@/components/organization/view-only-tooltip";
import {
  CONFIGURATION_OVERLAY_OPTIONS,
  ConfigurationOverlay,
} from "@/components/overlays/configuration-overlay";
import { useOverlayActions } from "@/components/overlays/overlay-provider";
import { Button } from "@/components/ui/button";
import { DeletedWorkflowBanner } from "@/components/workflow/deleted-workflow-banner";
import { NodeConfigPanel } from "@/components/workflow/node-config-panel";
import { useGatedWorkflowWarning } from "@/hooks/use-features";
import {
  BELOW_LG_QUERY,
  mediaQueryMatches,
  useIsMobile,
  useMediaQuery,
} from "@/hooks/use-mobile";
import {
  ApiError,
  api,
  WORKFLOW_SAVE_ERROR_TOAST,
  workflowSaveErrorMessage,
} from "@/lib/api-client";
import { signInAnonymously, useSession } from "@/lib/auth-client";
import {
  getPendingClaim,
  useClaimWorkflow,
} from "@/lib/hooks/use-claim-workflow";
import { useOrgAccess } from "@/lib/hooks/use-org-access";
import { SYSTEM_ACTION_INTEGRATIONS } from "@/lib/integrations/system";
import {
  integrationsAtom,
  integrationsLoadedAtom,
  integrationsVersionAtom,
} from "@/lib/integrations-store";
import { refetchSidebar } from "@/lib/refetch-sidebar";
import type { IntegrationType } from "@/lib/types/integration";
import {
  PANEL_WIDTH_PERCENT,
  panelSeparatorValues,
  pxAsWindowPercent,
  readSidePanelCollapsed,
  rootTokenPx,
  sidePanelCookieName,
} from "@/lib/workflow/editor/side-panel-state";
import { RUN_LINK_PARAM } from "@/lib/workflow/run-links";
import {
  RUNNING_POLL_MS,
  selectedRunPollMs,
  selectedRunPollMsAfterError,
} from "@/lib/workflow/run-polling";
import {
  canvasNodeStatus,
  currentExecutionIdAtom,
  currentWorkflowDescriptionAtom,
  currentWorkflowIdAtom,
  currentWorkflowInputSchemaAtom,
  currentWorkflowIsListedAtom,
  currentWorkflowKeyAtom,
  currentWorkflowListedAtAtom,
  currentWorkflowListedSlugAtom,
  currentWorkflowNameAtom,
  currentWorkflowOutputMappingAtom,
  currentWorkflowPriceUsdcAtom,
  currentWorkflowProjectIdAtom,
  currentWorkflowPublicTagsAtom,
  currentWorkflowShareExecutionStatusAtom,
  currentWorkflowTagIdAtom,
  currentWorkflowVisibilityAtom,
  edgesAtom,
  hasSidebarBeenShownAtom,
  hasUnsavedChangesAtom,
  isExecutingAtom,
  isGeneratingAtom,
  isPanelAnimatingAtom,
  isSavingAtom,
  isSidebarCollapsedAtom,
  isWorkflowEnabled,
  isWorkflowOwnerAtom,
  isWorkflowViewerAtom,
  newlyCreatedNodeIdAtom,
  nodesAtom,
  previewVersionAtom,
  propertiesPanelActiveTabAtom,
  rightPanelWidthAtom,
  rightPanelWidthPctAtom,
  selectedExecutionIdAtom,
  selectedNodeAtom,
  triggerExecuteAtom,
  updateNodeDataAtom,
  type WorkflowNode,
  type WorkflowVisibility,
  workflowDeletedAtAtom,
  workflowNotFoundAtom,
} from "@/lib/workflow/store";
import {
  useExitPreviewOnLeavingHistory,
  useVersionPreview,
} from "@/lib/workflow/use-version-preview";
import { findActionById } from "@/plugins/registry";

type WorkflowPageProps = {
  params: Promise<{ workflowId: string }>;
};

type WorkflowEditorProps = {
  workflowId: string;
};

// Helper to get required integration type for an action
function getRequiredIntegrationType(
  actionType: string
): IntegrationType | undefined {
  const action = findActionById(actionType);
  return (
    (action?.integration as IntegrationType | undefined) ||
    SYSTEM_ACTION_INTEGRATIONS[actionType]
  );
}

// Helper to check and fix a single node's integration
type IntegrationFixResult = {
  nodeId: string;
  newIntegrationId: string | undefined;
};

function checkNodeIntegration(
  node: WorkflowNode,
  allIntegrations: { id: string; type: string }[],
  validIntegrationIds: Set<string>
): IntegrationFixResult | null {
  const actionType = node.data.config?.actionType as string | undefined;
  if (!actionType) {
    return null;
  }

  const integrationType = getRequiredIntegrationType(actionType);
  if (!integrationType) {
    return null;
  }

  const currentIntegrationId = node.data.config?.integrationId as
    | string
    | undefined;
  const hasValidIntegration =
    currentIntegrationId && validIntegrationIds.has(currentIntegrationId);

  if (hasValidIntegration) {
    return null;
  }

  // Find available integrations of this type
  const available = allIntegrations.filter((i) => i.type === integrationType);

  if (available.length === 1) {
    return { nodeId: node.id, newIntegrationId: available[0].id };
  }
  if (available.length === 0 && currentIntegrationId) {
    return { nodeId: node.id, newIntegrationId: undefined };
  }
  return null;
}

// Helper to check if target is an input element
function isInputElement(target: HTMLElement): boolean {
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA";
}

// Helper to check if we're in Monaco editor
function isInMonacoEditor(target: HTMLElement): boolean {
  return target.closest(".monaco-editor") !== null;
}

const WorkflowEditor = ({ workflowId }: WorkflowEditorProps) => {
  const searchParams = useSearchParams();
  const router = useRouter();
  const isMobile = useIsMobile();
  const { open: openOverlay } = useOverlayActions();
  // From md to lg the side panel has a fixed width and opens over the canvas.
  const isBelowLg = useMediaQuery(BELOW_LG_QUERY);
  const [isGenerating, setIsGenerating] = useAtom(isGeneratingAtom);
  const [_isSaving, setIsSaving] = useAtom(isSavingAtom);
  const [nodes] = useAtom(nodesAtom);

  // Check if workflow has a trigger node - panels only show when trigger exists
  const hasTriggerNode = useMemo(
    () => nodes.some((node) => node.data.type === "trigger"),
    [nodes]
  );

  const [edges] = useAtom(edgesAtom);
  const [currentWorkflowId] = useAtom(currentWorkflowIdAtom);
  const workflowActionTypes = useMemo(
    () =>
      nodes
        .filter((node) => node.data.type === "action")
        .map((node) => {
          const cfg = node.data.config;
          const value =
            cfg && typeof cfg === "object" && "actionType" in cfg
              ? (cfg as { actionType?: unknown }).actionType
              : undefined;
          return typeof value === "string" ? value : "";
        })
        .filter((s) => s.length > 0),
    [nodes]
  );
  useGatedWorkflowWarning(
    currentWorkflowId === workflowId ? workflowId : null,
    workflowActionTypes
  );
  const [selectedExecutionId, setSelectedExecutionId] = useAtom(
    selectedExecutionIdAtom
  );
  const [isExecuting, setIsExecuting] = useAtom(isExecutingAtom);
  const setCurrentExecutionId = useSetAtom(currentExecutionIdAtom);
  const setNodes = useSetAtom(nodesAtom);
  const setEdges = useSetAtom(edgesAtom);
  const setPreviewVersion = useSetAtom(previewVersionAtom);
  const setCurrentWorkflowId = useSetAtom(currentWorkflowIdAtom);
  const setCurrentWorkflowName = useSetAtom(currentWorkflowNameAtom);
  const setCurrentWorkflowDescription = useSetAtom(
    currentWorkflowDescriptionAtom
  );
  const setCurrentWorkflowProjectId = useSetAtom(currentWorkflowProjectIdAtom);
  const setCurrentWorkflowTagId = useSetAtom(currentWorkflowTagIdAtom);
  const setCurrentWorkflowKey = useSetAtom(currentWorkflowKeyAtom);
  const updateNodeData = useSetAtom(updateNodeDataAtom);
  const setHasUnsavedChanges = useSetAtom(hasUnsavedChangesAtom);
  const [workflowNotFound, setWorkflowNotFound] = useAtom(workflowNotFoundAtom);
  const setTriggerExecute = useSetAtom(triggerExecuteAtom);
  const setRightPanelWidth = useSetAtom(rightPanelWidthAtom);
  const setIsPanelAnimating = useSetAtom(isPanelAnimatingAtom);
  const [hasSidebarBeenShown, setHasSidebarBeenShown] = useAtom(
    hasSidebarBeenShownAtom
  );
  const [panelCollapsed, setPanelCollapsed] = useAtom(isSidebarCollapsedAtom);
  const setCurrentWorkflowVisibility = useSetAtom(
    currentWorkflowVisibilityAtom
  );
  const [isOwner, setIsWorkflowOwner] = useAtom(isWorkflowOwnerAtom);
  const setIsWorkflowViewer = useSetAtom(isWorkflowViewerAtom);
  const [workflowDeletedAt, setWorkflowDeletedAt] = useAtom(
    workflowDeletedAtAtom
  );
  const { isViewer } = useOrgAccess();
  const setIsWorkflowEnabled = useSetAtom(isWorkflowEnabled); // keeperhub custom field //
  const setCurrentWorkflowPublicTags = useSetAtom(
    currentWorkflowPublicTagsAtom
  );
  const setCurrentWorkflowIsListed = useSetAtom(currentWorkflowIsListedAtom);
  const setCurrentWorkflowListedSlug = useSetAtom(
    currentWorkflowListedSlugAtom
  );
  const setCurrentWorkflowListedAt = useSetAtom(currentWorkflowListedAtAtom);
  const setCurrentWorkflowInputSchema = useSetAtom(
    currentWorkflowInputSchemaAtom
  );
  const setCurrentWorkflowOutputMapping = useSetAtom(
    currentWorkflowOutputMappingAtom
  );
  const setCurrentWorkflowPriceUsdc = useSetAtom(currentWorkflowPriceUsdcAtom);
  const setCurrentWorkflowShareExecutionStatus = useSetAtom(
    currentWorkflowShareExecutionStatusAtom
  );
  const setSelectedNode = useSetAtom(selectedNodeAtom);
  const setActiveTab = useSetAtom(propertiesPanelActiveTabAtom);
  const setNewlyCreatedNodeId = useSetAtom(newlyCreatedNodeIdAtom);
  const setGlobalIntegrations = useSetAtom(integrationsAtom);
  const setIntegrationsLoaded = useSetAtom(integrationsLoadedAtom);
  const integrationsVersion = useAtomValue(integrationsVersionAtom);
  const { data: session } = useSession();

  // Helper to create anonymous session if needed
  const ensureSession = useCallback(async () => {
    if (!session) {
      await signInAnonymously();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, [session]);

  // Panel width (viewport %), shared with the version-history panel so the
  // two right-docked panels stay the same size and resizing keeps them in sync.
  const [panelWidth, setPanelWidth] = useAtom(rightPanelWidthPctAtom);
  // From lg the dragged width, never narrower than the panel's floor.
  const desktopPanelWidth = `max(${panelWidth}%, var(--editor-panel-min-width))`;
  // The floor as a whole share of the window, so the resize handle reports what
  // renders and a window resize re-renders only when that share changes.
  const [panelFloorPercent, setPanelFloorPercent] = useState(0);
  const separator = panelSeparatorValues(panelWidth, panelFloorPercent);
  useEffect(() => {
    const measure = (): void =>
      setPanelFloorPercent(
        pxAsWindowPercent(
          rootTokenPx("--editor-panel-min-width"),
          window.innerWidth
        )
      );
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  // Start visible if sidebar has already been shown (switching between workflows)
  const [panelVisible, setPanelVisible] = useState(hasSidebarBeenShown);
  const [isDraggingResize, setIsDraggingResize] = useState(false);
  const isResizing = useRef(false);
  const hasReadCookies = useRef(false);

  // Read sidebar preferences from cookies on mount (after hydration)
  useEffect(() => {
    if (hasReadCookies.current) {
      return;
    }
    hasReadCookies.current = true;

    // Read width
    const widthCookie = document.cookie
      .split("; ")
      .find((row) => row.startsWith("sidebar-width="));
    if (widthCookie) {
      const value = Number.parseFloat(widthCookie.split("=")[1]);
      if (!Number.isNaN(value) && value >= 20 && value <= 50) {
        setPanelWidth(value);
      }
    }
  }, [setPanelWidth]);

  const openPanelButtonRef = useRef<HTMLButtonElement>(null);
  const closePanelButtonRef = useRef<HTMLButtonElement>(null);
  // Each button unmounts once used, so focus moves to its counterpart.
  const focusPanelButton = useCallback((open: boolean) => {
    requestAnimationFrame(() =>
      (open ? closePanelButtonRef : openPanelButtonRef).current?.focus({
        preventScroll: true,
      })
    );
  }, []);
  const sidePanelRef = useRef<HTMLDivElement>(null);

  // The open state is kept per layout (from md to lg it starts closed), read
  // again when the layout changes. The query covers the hook's hydration value.
  const panelLayoutBelowLg = useRef(false);
  // A value just read and not yet rendered: the render before it must not
  // write the old value over the cookie.
  const pendingCollapsedRead = useRef<boolean | null>(null);
  const renderedCollapsed = useRef(panelCollapsed);
  renderedCollapsed.current = panelCollapsed;
  useEffect(() => {
    const belowLg = isBelowLg || mediaQueryMatches(BELOW_LG_QUERY);
    const collapsed = readSidePanelCollapsed(document.cookie, belowLg);
    panelLayoutBelowLg.current = belowLg;
    const closing = collapsed && !renderedCollapsed.current;
    pendingCollapsedRead.current =
      collapsed === renderedCollapsed.current ? null : collapsed;
    setPanelCollapsed(collapsed);
    // The closed panel is inert: focus inside it would fall to the body.
    if (
      closing &&
      (sidePanelRef.current?.contains(document.activeElement) ?? false)
    ) {
      focusPanelButton(false);
    }
  }, [isBelowLg, setPanelCollapsed, focusPanelButton]);

  // Save sidebar width to cookie when it changes (skip initial render)
  const hasInitialized = useRef(false);
  useEffect(() => {
    if (!hasInitialized.current) {
      hasInitialized.current = true;
      return;
    }
    // biome-ignore lint/suspicious/noDocumentCookie: simple cookie storage for sidebar width
    document.cookie = `sidebar-width=${panelWidth}; path=/; max-age=31536000`; // 1 year
  }, [panelWidth]);

  // Save collapsed state to cookie when it changes
  useEffect(() => {
    if (!hasReadCookies.current) {
      return;
    }
    const pending = pendingCollapsedRead.current;
    if (pending !== null) {
      if (panelCollapsed === pending) {
        pendingCollapsedRead.current = null;
      }
      return;
    }
    const name = sidePanelCookieName(panelLayoutBelowLg.current);
    // biome-ignore lint/suspicious/noDocumentCookie: simple cookie storage for sidebar state
    document.cookie = `${name}=${panelCollapsed}; path=/; max-age=31536000`; // 1 year
  }, [panelCollapsed]);

  // Trigger slide-in animation on mount (only for homepage -> workflow transition)
  useEffect(() => {
    // Check if we came from homepage
    const shouldAnimate = sessionStorage.getItem("animate-sidebar") === "true";
    sessionStorage.removeItem("animate-sidebar");

    // Skip animation if sidebar has already been shown (switching between workflows)
    // or if we didn't come from homepage (direct load, refresh)
    if (hasSidebarBeenShown || !shouldAnimate) {
      setPanelVisible(true);
      setHasSidebarBeenShown(true);
      return;
    }

    // Set animating state before starting
    setIsPanelAnimating(true);
    // Delay to ensure the canvas is visible at full width first
    const timer = setTimeout(() => {
      setPanelVisible(true);
      setHasSidebarBeenShown(true);
    }, 100);
    // Clear animating state after animation completes (300ms + buffer)
    const animationTimer = setTimeout(() => setIsPanelAnimating(false), 400);
    return () => {
      clearTimeout(timer);
      clearTimeout(animationTimer);
      setIsPanelAnimating(false);
    };
  }, [hasSidebarBeenShown, setHasSidebarBeenShown, setIsPanelAnimating]);

  // Set right panel width for AI prompt positioning
  // Only set it after the panel is visible (animated in) to coordinate the animation
  useEffect(() => {
    if (!isMobile && panelVisible && !panelCollapsed) {
      setRightPanelWidth(
        isBelowLg ? "var(--editor-panel-tablet-width)" : desktopPanelWidth
      );
    } else {
      // During initial render or when collapsed, set to null so prompt is centered
      setRightPanelWidth(null);
    }
    return () => {
      setRightPanelWidth(null);
    };
  }, [
    isMobile,
    isBelowLg,
    setRightPanelWidth,
    desktopPanelWidth,
    panelVisible,
    panelCollapsed,
  ]);

  // Handle panel resize
  const handleResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      isResizing.current = true;
      setIsDraggingResize(true);

      const handleMouseMove = (moveEvent: MouseEvent) => {
        if (!isResizing.current) {
          return;
        }
        const newWidth =
          ((window.innerWidth - moveEvent.clientX) / window.innerWidth) * 100;
        // Clamp between 20% and 50%
        setPanelWidth(
          Math.min(
            PANEL_WIDTH_PERCENT.max,
            Math.max(PANEL_WIDTH_PERCENT.min, newWidth)
          )
        );
      };

      const handleMouseUp = () => {
        isResizing.current = false;
        setIsDraggingResize(false);
        document.removeEventListener("mousemove", handleMouseMove);
        document.removeEventListener("mouseup", handleMouseUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      };

      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    [setPanelWidth]
  );

  const setPanelOpen = useCallback(
    (open: boolean) => {
      setIsPanelAnimating(true);
      setPanelCollapsed(!open);
      setTimeout(() => setIsPanelAnimating(false), 350);
    },
    [setIsPanelAnimating, setPanelCollapsed]
  );
  // From md to lg the panel covers the canvas: Escape inside it closes it.
  const isPanelOpen = panelVisible && !panelCollapsed;
  useEffect(() => {
    if (!(isBelowLg && isPanelOpen)) {
      return;
    }
    // A click on the panel's plain text leaves focus on the body.
    let pointerInPanel = false;
    const onPointerDown = (event: PointerEvent): void => {
      pointerInPanel =
        sidePanelRef.current?.contains(event.target as Node) ?? false;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const inPanel =
        sidePanelRef.current?.contains(target) ||
        (target === document.body && pointerInPanel);
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        !target ||
        !inPanel ||
        // Fields (Monaco's EditContext focuses a div role=textbox) and open
        // pickers use Escape themselves; portaled menus are outside.
        isInputElement(target) ||
        isInMonacoEditor(target) ||
        target.closest(
          "[contenteditable='true'], [role='textbox'], [role='combobox'][aria-expanded='true']"
        )
      ) {
        return;
      }
      setPanelOpen(false);
      focusPanelButton(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isBelowLg, isPanelOpen, setPanelOpen, focusPanelButton]);

  // Cmd/Ctrl+B toggles the panel; closed from inside, focus goes to its open button.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!((e.metaKey || e.ctrlKey) && e.key === "b")) {
        return;
      }
      e.preventDefault();
      const closingFromInside =
        !renderedCollapsed.current &&
        (sidePanelRef.current?.contains(document.activeElement) ?? false);
      setIsPanelAnimating(true);
      setPanelCollapsed((prev) => !prev);
      setTimeout(() => setIsPanelAnimating(false), 350);
      if (closingFromInside) {
        focusPanelButton(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [focusPanelButton, setIsPanelAnimating, setPanelCollapsed]);

  // The panel's real width, on the root, so editor toasts can fit inside it.
  const hasSidePanel = !isMobile && hasTriggerNode;
  useEffect(() => {
    const panel = sidePanelRef.current;
    if (!(hasSidePanel && panel)) {
      return;
    }
    const root = document.documentElement;
    const observer = new ResizeObserver(() => {
      root.style.setProperty("--editor-panel-width", `${panel.offsetWidth}px`);
    });
    observer.observe(panel);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--editor-panel-width");
    };
  }, [hasSidePanel]);

  // Ref to track polling interval
  const executionPollingIntervalRef = useRef<NodeJS.Timeout | null>(null);
  // Ref to track polling interval for selected execution
  const selectedExecutionPollingIntervalRef = useRef<NodeJS.Timeout | null>(
    null
  );
  // Ref to access current nodes without triggering effect re-runs
  const nodesRef = useRef(nodes);

  // Keep nodes ref in sync
  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  // Helper function to generate workflow from AI
  const generateWorkflowFromAI = useCallback(
    async (prompt: string) => {
      setIsGenerating(true);
      setCurrentWorkflowId(workflowId);
      setCurrentWorkflowName("AI Generated Workflow");

      try {
        const workflowData = await api.ai.generate(prompt);

        // Clear selection on all nodes
        const nodesWithoutSelection = (workflowData.nodes || []).map(
          (node: WorkflowNode) => ({ ...node, selected: false })
        );
        setNodes(nodesWithoutSelection);
        setEdges(workflowData.edges || []);
        setCurrentWorkflowName(workflowData.name || "AI Generated Workflow");

        await api.workflow.update(workflowId, {
          name: workflowData.name,
          description: workflowData.description,
          nodes: workflowData.nodes,
          edges: workflowData.edges,
        });
      } catch (error) {
        console.error("Failed to generate workflow:", error);
        toast.error(
          workflowSaveErrorMessage(error, "Failed to generate workflow"),
          WORKFLOW_SAVE_ERROR_TOAST
        );
      } finally {
        setIsGenerating(false);
      }
    },
    [
      workflowId,
      setIsGenerating,
      setCurrentWorkflowId,
      setCurrentWorkflowName,
      setNodes,
      setEdges,
    ]
  );

  const hydrateListingAtoms = useCallback(
    (workflow: {
      isListed?: boolean;
      listedSlug?: string | null;
      listedAt?: string | null;
      inputSchema?: Record<string, unknown> | null;
      outputMapping?: Record<string, unknown> | null;
      priceUsdcPerCall?: string | null;
      shareExecutionStatus?: boolean;
    }) => {
      setCurrentWorkflowIsListed(workflow.isListed ?? false);
      setCurrentWorkflowListedSlug(workflow.listedSlug ?? null);
      setCurrentWorkflowListedAt(workflow.listedAt ?? null);
      setCurrentWorkflowInputSchema(workflow.inputSchema ?? null);
      setCurrentWorkflowOutputMapping(workflow.outputMapping ?? null);
      setCurrentWorkflowPriceUsdc(workflow.priceUsdcPerCall ?? null);
      setCurrentWorkflowShareExecutionStatus(
        workflow.shareExecutionStatus ?? false
      );
    },
    [
      setCurrentWorkflowIsListed,
      setCurrentWorkflowListedSlug,
      setCurrentWorkflowListedAt,
      setCurrentWorkflowInputSchema,
      setCurrentWorkflowOutputMapping,
      setCurrentWorkflowPriceUsdc,
      setCurrentWorkflowShareExecutionStatus,
    ]
  );

  // Helper function to load existing workflow
  const loadExistingWorkflow = useCallback(async () => {
    try {
      const workflow = await api.workflow.getById(workflowId);

      if (!workflow) {
        setWorkflowNotFound(true);
        return;
      }

      // Reset node statuses to idle and clear selection when loading from database
      const nodesWithIdleStatus = workflow.nodes.map((node: WorkflowNode) => ({
        ...node,
        selected: false,
        data: {
          ...node.data,
          status: "idle" as const,
        },
      }));

      setNodes(nodesWithIdleStatus);
      setEdges(workflow.edges);
      setCurrentWorkflowId(workflow.id);
      setCurrentWorkflowName(workflow.name);
      setCurrentWorkflowDescription(workflow.description || "");
      setCurrentWorkflowVisibility(
        (workflow.visibility as WorkflowVisibility) ?? "private"
      );
      // A deleted workflow opens read-only: run, save, delete, run history
      // and alerts all refuse it server-side.
      const isDeleted = Boolean(workflow.deletedAt);
      setWorkflowDeletedAt(workflow.deletedAt ?? null);
      setIsWorkflowOwner(!isDeleted && workflow.isOwner !== false); // Default to true if not set
      setIsWorkflowViewer(
        !isDeleted && workflow.isOwner === false && workflow.canRead === true
      );
      setIsWorkflowEnabled(workflow.enabled ?? false); // keeperhub custom field //
      setCurrentWorkflowProjectId(workflow.projectId ?? null);
      setCurrentWorkflowTagId(workflow.tagId ?? null);
      setCurrentWorkflowKey(workflow.key ?? null);
      setCurrentWorkflowPublicTags(workflow.publicTags ?? []);
      hydrateListingAtoms(workflow);
      setHasUnsavedChanges(false);
      setWorkflowNotFound(false);

      // Auto-select an unconfigured action node (fresh workflow from homepage)
      const emptyAction = nodesWithIdleStatus.find(
        (n: WorkflowNode) =>
          n.data.type === "action" && !n.data.config?.actionType
      );
      if (emptyAction) {
        setNodes(
          nodesWithIdleStatus.map((n: WorkflowNode) => ({
            ...n,
            selected: n.id === emptyAction.id,
          }))
        );
        setSelectedNode(emptyAction.id);
        setActiveTab("properties");
        setNewlyCreatedNodeId(emptyAction.id);
      }
    } catch (error) {
      console.error("Failed to load workflow:", error);
      setWorkflowNotFound(true);
    }
  }, [
    workflowId,
    setNodes,
    setEdges,
    setCurrentWorkflowId,
    setCurrentWorkflowName,
    setCurrentWorkflowVisibility,
    setIsWorkflowOwner,
    setIsWorkflowViewer,
    setWorkflowDeletedAt,
    setIsWorkflowEnabled, // keeperhub custom field //
    setCurrentWorkflowProjectId,
    setCurrentWorkflowPublicTags,
    setCurrentWorkflowTagId,
    setCurrentWorkflowKey,
    setHasUnsavedChanges,
    setWorkflowNotFound,
    setCurrentWorkflowDescription,
    setSelectedNode,
    setActiveTab,
    setNewlyCreatedNodeId,
    hydrateListingAtoms,
  ]);

  const { claimPending } = useClaimWorkflow(workflowId, loadExistingWorkflow);
  // Track if we've already auto-fixed integrations for this workflow+version
  const lastAutoFixRef = useRef<{ workflowId: string; version: number } | null>(
    null
  );

  // KEEP-542: workflow identity atoms are global Jotai singletons that persist
  // across navigation. After viewing a hub workflow (isOwner=false,
  // visibility=public), those values leak into the next workflow page until
  // loadExistingWorkflow resolves — leaving the persistent toolbar showing
  // "Use Template" for the user's own workflow, and worse, wiring its
  // currentWorkflowId to the previously viewed hub template (so clicking
  // "Use Template" duplicates the hub workflow). useLayoutEffect resets the
  // identity/content atoms before paint so the toolbar never sees stale state.
  const previousWorkflowIdRef = useRef<string | null>(null);
  useLayoutEffect((): (() => void) => {
    if (previousWorkflowIdRef.current !== workflowId) {
      previousWorkflowIdRef.current = workflowId;
      setCurrentWorkflowId(null);
      setCurrentWorkflowName("");
      setCurrentWorkflowDescription("");
      setCurrentWorkflowVisibility("private");
      setIsWorkflowOwner(true);
      setIsWorkflowViewer(false);
      setWorkflowDeletedAt(null);
      setNodes([]);
      setEdges([]);
      setSelectedNode(null);
      setWorkflowNotFound(false);
      setPreviewVersion(null);
    }
    return (): void => {
      setCurrentWorkflowId(null);
      setCurrentWorkflowName("");
      setCurrentWorkflowDescription("");
      setCurrentWorkflowVisibility("private");
      setIsWorkflowOwner(true);
      setIsWorkflowViewer(false);
      setWorkflowDeletedAt(null);
      setNodes([]);
      setEdges([]);
      setSelectedNode(null);
      setWorkflowNotFound(false);
      setPreviewVersion(null);
    };
  }, [
    workflowId,
    setCurrentWorkflowId,
    setCurrentWorkflowName,
    setCurrentWorkflowDescription,
    setCurrentWorkflowVisibility,
    setIsWorkflowOwner,
    setIsWorkflowViewer,
    setWorkflowDeletedAt,
    setNodes,
    setEdges,
    setSelectedNode,
    setWorkflowNotFound,
    setPreviewVersion,
  ]);

  useEffect(() => {
    const loadWorkflowData = async () => {
      const pendingClaim = getPendingClaim();
      if (pendingClaim?.workflowId === workflowId) {
        return;
      }

      const isGeneratingParam = searchParams?.get("generating") === "true";
      const storedPrompt = sessionStorage.getItem("ai-prompt");
      const storedWorkflowId = sessionStorage.getItem("generating-workflow-id");

      // Check if state is already loaded for this workflow
      if (currentWorkflowId === workflowId && nodes.length > 0) {
        return;
      }

      // Check if we should generate from AI
      if (
        isGeneratingParam &&
        storedPrompt &&
        storedWorkflowId === workflowId
      ) {
        sessionStorage.removeItem("ai-prompt");
        sessionStorage.removeItem("generating-workflow-id");
        await generateWorkflowFromAI(storedPrompt);
      } else {
        await loadExistingWorkflow();
      }
    };

    loadWorkflowData();
  }, [
    workflowId,
    searchParams,
    currentWorkflowId,
    nodes.length,
    generateWorkflowFromAI,
    loadExistingWorkflow,
  ]);

  // Open a shared `?version=` link read-only: once the workflow is loaded,
  // reveal the History tab and (for a specific past version) preview it on the
  // canvas. "current" is the live version, so it opens history without a canvas
  // preview. Fires once per distinct version param; clears when removed.
  const { preview: previewVersionOnCanvas } = useVersionPreview();
  useExitPreviewOnLeavingHistory();
  const appliedVersionParamRef = useRef<string | null>(null);
  useEffect(() => {
    const raw = searchParams?.get("version");
    if (!raw) {
      appliedVersionParamRef.current = null;
      return;
    }
    if (
      currentWorkflowId === workflowId &&
      appliedVersionParamRef.current !== raw
    ) {
      appliedVersionParamRef.current = raw;
      setSelectedNode(null);
      setActiveTab("history");
      if (raw !== "current") {
        const version = Number.parseInt(raw, 10);
        if (!Number.isNaN(version)) {
          previewVersionOnCanvas(version);
        }
      }
    }
  }, [
    searchParams,
    currentWorkflowId,
    workflowId,
    previewVersionOnCanvas,
    setSelectedNode,
    setActiveTab,
  ]);

  // Deep-links: `?tab=history` from the activity feed opens the workflow-level
  // History tab (no specific version preview), and `?tab=runs` from a failure
  // alert opens Runs. Fires once per distinct tab param.
  const appliedTabParamRef = useRef<string | null>(null);
  useEffect(() => {
    const tab = searchParams?.get("tab");
    if (tab !== "history" && tab !== "runs") {
      appliedTabParamRef.current = null;
      return;
    }
    if (
      currentWorkflowId === workflowId &&
      appliedTabParamRef.current !== tab
    ) {
      appliedTabParamRef.current = tab;
      setSelectedNode(null);
      setActiveTab(tab);
    }
  }, [
    searchParams,
    currentWorkflowId,
    workflowId,
    setSelectedNode,
    setActiveTab,
  ]);

  // On phones the panel is an overlay, so a link to one run opens it.
  const runParam = searchParams?.get(RUN_LINK_PARAM) ?? null;
  const runLinkOverlayRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      isMobile &&
      runParam &&
      currentWorkflowId === workflowId &&
      runLinkOverlayRef.current !== runParam
    ) {
      runLinkOverlayRef.current = runParam;
      openOverlay(ConfigurationOverlay, {}, CONFIGURATION_OVERLAY_OPTIONS);
    }
  }, [isMobile, runParam, currentWorkflowId, workflowId, openOverlay]);

  // KEEP-323: Rehydrate the Run/Stop button when the page loads while an
  // execution is still in-flight. The toolbar's polling lives in component
  // memory, so a refresh mid-run leaves isExecutingAtom at its default
  // false and the button reverts to "Run". Here we detect a running
  // execution server-side, restore the atoms, and poll until it ends so
  // the button transitions back to "Run" automatically.
  const rehydratedWorkflowIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!currentWorkflowId || workflowDeletedAt) {
      return;
    }
    if (isExecuting) {
      return;
    }
    if (rehydratedWorkflowIdRef.current === currentWorkflowId) {
      return;
    }

    let cancelled = false;
    let intervalId: NodeJS.Timeout | null = null;

    const isInFlightStatus = (status: string): boolean =>
      status === "running" || status === "pending";

    const pollResumedExecution = (executionId: string): void => {
      const poll = async (): Promise<void> => {
        try {
          const statusData = await api.workflow.getExecutionStatus(executionId);
          if (isInFlightStatus(statusData.status)) {
            return;
          }
          if (intervalId) {
            clearInterval(intervalId);
            intervalId = null;
          }
          if (executionPollingIntervalRef.current === intervalId) {
            executionPollingIntervalRef.current = null;
          }
          setIsExecuting(false);
          setCurrentExecutionId(null);
        } catch (error) {
          console.error("Failed to poll resumed execution:", error);
        }
      };

      poll();
      intervalId = setInterval(poll, 500);
      executionPollingIntervalRef.current = intervalId;
    };

    const rehydrate = async (): Promise<void> => {
      try {
        const { executions } = await api.workflow.getExecutions(
          currentWorkflowId,
          { limit: 50 }
        );
        if (cancelled) {
          return;
        }
        rehydratedWorkflowIdRef.current = currentWorkflowId;
        const inFlight = executions.find((execution) =>
          isInFlightStatus(execution.status)
        );
        if (!inFlight) {
          return;
        }
        setCurrentExecutionId(inFlight.id);
        setIsExecuting(true);
        // A link to a run shows that run instead.
        if (!new URLSearchParams(window.location.search).has(RUN_LINK_PARAM)) {
          setSelectedExecutionId(inFlight.id);
        }
        pollResumedExecution(inFlight.id);
      } catch (error) {
        console.error("Failed to rehydrate execution state:", error);
      }
    };

    rehydrate();

    return (): void => {
      cancelled = true;
      if (intervalId) {
        clearInterval(intervalId);
      }
      if (executionPollingIntervalRef.current === intervalId) {
        executionPollingIntervalRef.current = null;
      }
    };
  }, [
    currentWorkflowId,
    workflowDeletedAt,
    isExecuting,
    setIsExecuting,
    setCurrentExecutionId,
    setSelectedExecutionId,
  ]);

  // Auto-fix invalid/missing integrations on workflow load or when integrations change
  useEffect(() => {
    // Skip if no nodes or no workflow
    if (nodes.length === 0 || !currentWorkflowId) {
      return;
    }

    // Skip for non-owners (they can't modify the workflow and may not be authenticated)
    if (!isOwner) {
      return;
    }

    // Skip if already checked for this workflow+version combination
    const lastFix = lastAutoFixRef.current;
    if (
      lastFix &&
      lastFix.workflowId === currentWorkflowId &&
      lastFix.version === integrationsVersion
    ) {
      return;
    }

    const autoFixIntegrations = async () => {
      try {
        const allIntegrations = await api.integration.getAll();
        setGlobalIntegrations(allIntegrations);
        setIntegrationsLoaded(true);

        const validIds = new Set(allIntegrations.map((i) => i.id));
        const fixes = nodes
          .map((node) => checkNodeIntegration(node, allIntegrations, validIds))
          .filter((fix): fix is IntegrationFixResult => fix !== null);

        for (const fix of fixes) {
          const node = nodes.find((n) => n.id === fix.nodeId);
          if (node) {
            updateNodeData({
              id: fix.nodeId,
              data: {
                config: {
                  ...node.data.config,
                  integrationId: fix.newIntegrationId,
                },
              },
            });
          }
        }

        lastAutoFixRef.current = {
          workflowId: currentWorkflowId,
          version: integrationsVersion,
        };
        if (fixes.length > 0) {
          setHasUnsavedChanges(true);
        }
      } catch (error) {
        console.error("Failed to auto-fix integrations:", error);
      }
    };

    autoFixIntegrations();
  }, [
    nodes,
    currentWorkflowId,
    integrationsVersion,
    isOwner,
    updateNodeData,
    setGlobalIntegrations,
    setIntegrationsLoaded,
    setHasUnsavedChanges,
  ]);

  // Keyboard shortcuts
  const handleSave = useCallback(async () => {
    if (!currentWorkflowId || isGenerating || !isOwner) {
      return;
    }
    setIsSaving(true);
    try {
      await api.workflow.update(currentWorkflowId, { nodes, edges });
      setHasUnsavedChanges(false);
    } catch (error) {
      console.error("Failed to save workflow:", error);
      toast.error(
        workflowSaveErrorMessage(error, "Failed to save workflow"),
        WORKFLOW_SAVE_ERROR_TOAST
      );
    } finally {
      setIsSaving(false);
    }
  }, [
    currentWorkflowId,
    nodes,
    edges,
    isGenerating,
    isOwner,
    setIsSaving,
    setHasUnsavedChanges,
  ]);

  // Helper to handle save shortcut
  const handleSaveShortcut = useCallback(
    (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        e.stopPropagation();
        handleSave();
        return true;
      }
      return false;
    },
    [handleSave]
  );

  // Helper to handle run shortcut
  // Uses triggerExecuteAtom to share the same execute flow as the Run button
  // This ensures keyboard shortcut goes through the same checks (e.g., missing integrations)
  const handleRunShortcut = useCallback(
    (e: KeyboardEvent, target: HTMLElement) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        if (!(isInputElement(target) || isInMonacoEditor(target))) {
          e.preventDefault();
          e.stopPropagation();
          // Trigger execute via atom - the toolbar will handle it
          if (isOwner) {
            setTriggerExecute(true);
          }
        }
        return true;
      }
      return false;
    },
    [setTriggerExecute, isOwner]
  );

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;

      // Handle save shortcut
      if (handleSaveShortcut(e)) {
        return;
      }

      // Handle run shortcut
      if (handleRunShortcut(e, target)) {
        return;
      }
    };

    // Use capture phase only to ensure we can intercept before other handlers
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [handleSaveShortcut, handleRunShortcut]);

  // Cleanup polling interval on unmount
  useEffect(
    () => () => {
      if (executionPollingIntervalRef.current) {
        clearInterval(executionPollingIntervalRef.current);
      }
      if (selectedExecutionPollingIntervalRef.current) {
        clearInterval(selectedExecutionPollingIntervalRef.current);
      }
    },
    []
  );

  // Poll for selected execution status
  useEffect(() => {
    // Clear existing interval if any
    if (selectedExecutionPollingIntervalRef.current) {
      clearInterval(selectedExecutionPollingIntervalRef.current);
      selectedExecutionPollingIntervalRef.current = null;
    }

    // If no execution is selected or it's the currently running one, don't poll
    if (!selectedExecutionId) {
      // Reset all node statuses when no execution is selected
      for (const node of nodesRef.current) {
        updateNodeData({ id: node.id, data: { status: "idle" } });
      }
      return;
    }

    // Start polling for the selected execution
    let pollMs: number | null = RUNNING_POLL_MS;
    let cancelled = false;
    const pollEvery = (nextMs: number | null) => {
      if (nextMs === pollMs || !selectedExecutionPollingIntervalRef.current) {
        return;
      }
      clearInterval(selectedExecutionPollingIntervalRef.current);
      selectedExecutionPollingIntervalRef.current =
        nextMs === null ? null : setInterval(pollSelectedExecution, nextMs);
      pollMs = nextMs;
    };
    const pollSelectedExecution = async () => {
      try {
        const statusData =
          await api.workflow.getExecutionStatus(selectedExecutionId);
        // Another run was selected meanwhile; its own poll owns the interval now.
        if (cancelled) {
          return;
        }

        // Update node statuses based on the execution logs
        for (const nodeStatus of statusData.nodeStatuses) {
          updateNodeData({
            id: nodeStatus.nodeId,
            data: { status: canvasNodeStatus(nodeStatus) },
          });
        }

        // Stop when complete; a not landed run is read again slowly, as it can re-settle.
        pollEvery(selectedRunPollMs(statusData.status));
      } catch (error) {
        console.error("Failed to poll selected execution status:", error);
        // A refused read (gone, no access) ends the poll; others are retried slowly.
        if (!cancelled) {
          pollEvery(
            selectedRunPollMsAfterError(
              error instanceof ApiError ? error.status : undefined
            )
          );
        }
      }
    };

    // Poll immediately and then at the running rate until the status says otherwise
    pollSelectedExecution();
    const pollInterval = setInterval(pollSelectedExecution, RUNNING_POLL_MS);
    selectedExecutionPollingIntervalRef.current = pollInterval;

    return () => {
      cancelled = true;
      if (selectedExecutionPollingIntervalRef.current) {
        clearInterval(selectedExecutionPollingIntervalRef.current);
        selectedExecutionPollingIntervalRef.current = null;
      }
    };
  }, [selectedExecutionId, updateNodeData]);

  // The panel's left edge: its border line and the close button.
  const panelEdge = (
    <>
      <div className="absolute inset-y-0 left-0 w-px bg-border" />
      {!(isDraggingResize || panelCollapsed) && (
        <button
          aria-controls="editor-side-panel"
          aria-expanded={true}
          aria-label="Close side panel"
          className="absolute top-3 left-0 flex size-6 -translate-x-1/2 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm transition-colors hover:bg-muted hover:text-foreground pointer-coarse:size-11"
          onClick={(e) => {
            e.stopPropagation();
            setPanelOpen(false);
            focusPanelButton(false);
          }}
          onMouseDown={(e) => e.stopPropagation()}
          ref={closePanelButtonRef}
          type="button"
        >
          <ChevronRight aria-hidden="true" className="size-3.5" />
        </button>
      )}
    </>
  );

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden">
      <DeletedWorkflowBanner />

      {/* Workflow not found overlay */}
      {workflowNotFound && !claimPending && (
        <div className="pointer-events-auto absolute inset-0 z-20 flex items-center justify-center">
          <div className="rounded-lg border bg-background p-8 text-center shadow-lg">
            <h1 className="mb-2 font-semibold text-2xl">Workflow Not Found</h1>
            <p className="mb-6 text-muted-foreground">
              The workflow you're looking for doesn't exist or has been deleted.
            </p>
            <div className="flex justify-center gap-3">
              <ViewOnlyTooltip isViewer={isViewer}>
                <Button
                  className="gap-2"
                  disabled={isViewer}
                  onClick={async () => {
                    try {
                      await ensureSession();
                      const triggerId = `trigger-${Date.now()}`;
                      const actionId = `action-${Date.now()}`;
                      const triggerNode = {
                        id: triggerId,
                        type: "trigger" as const,
                        position: { x: 400, y: 200 },
                        data: {
                          label: "",
                          type: "trigger" as const,
                          config: { triggerType: "Manual" },
                          status: "idle" as const,
                        },
                      };
                      const actionNode = {
                        id: actionId,
                        type: "action" as const,
                        position: { x: 672, y: 200 },
                        selected: true,
                        data: {
                          label: "",
                          type: "action" as const,
                          config: {},
                          status: "idle" as const,
                        },
                      };
                      const newWorkflow = await api.workflow.create({
                        name: "Untitled Workflow",
                        description: "",
                        nodes: [triggerNode, actionNode],
                        edges: [
                          {
                            id: `edge-${Date.now()}`,
                            source: triggerId,
                            target: actionId,
                            type: "animated",
                          },
                        ],
                      });
                      refetchSidebar({ workflowCreated: true });
                      router.replace(`/workflows/${newWorkflow.id}`);
                    } catch (error) {
                      console.error("Failed to create workflow:", error);
                      toast.error(
                        "Failed to create workflow. Please try again."
                      );
                    }
                  }}
                >
                  <Plus className="size-4" />
                  Start building
                </Button>
              </ViewOnlyTooltip>
              <Button
                className="gap-2"
                onClick={() => router.push("/hub")}
                variant="outline"
              >
                <Globe className="size-4" />
                Browse Templates
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Expand button when panel is collapsed - only show if trigger exists */}
      {!isMobile && hasTriggerNode && panelCollapsed && (
        <button
          aria-controls="editor-side-panel"
          aria-expanded={false}
          aria-label="Open side panel"
          className="pointer-events-auto absolute top-[calc(var(--header-height)+var(--app-banner-height,0px)+0.75rem)] right-0 z-20 flex size-6 items-center justify-center rounded-l-full border border-r-0 bg-background text-muted-foreground shadow-sm transition-colors hover:bg-muted hover:text-foreground pointer-coarse:size-11"
          onClick={() => {
            setPanelOpen(true);
            focusPanelButton(true);
          }}
          ref={openPanelButtonRef}
          type="button"
        >
          <ChevronLeft aria-hidden="true" className="size-4" />
        </button>
      )}

      {/* Right panel overlay (desktop only) - only show if trigger exists */}
      {hasSidePanel && (
        <div
          className="pointer-events-auto absolute top-[calc(var(--header-height)+var(--app-banner-height,0px))] right-0 bottom-0 z-20 w-(--editor-panel-tablet-width) border-l bg-background transition-transform duration-300 ease-out lg:w-(--right-panel-width)"
          data-editor-side-panel={isPanelOpen ? "open" : "closed"}
          id="editor-side-panel"
          // A closed panel is off screen: out of the tab order and the a11y tree.
          inert={!isPanelOpen}
          ref={sidePanelRef}
          style={
            {
              "--right-panel-width": desktopPanelWidth,
              transform: isPanelOpen ? "translateX(0)" : "translateX(100%)",
            } as CSSProperties
          }
        >
          {/* Below lg the width is fixed: the edge is no separator and no tab stop. */}
          {isBelowLg ? (
            <div className="absolute inset-y-0 left-0 z-10 w-3">
              {panelEdge}
            </div>
          ) : (
            // biome-ignore lint/a11y/useSemanticElements: custom resize handle
            <div
              aria-orientation="vertical"
              aria-valuemax={separator.max}
              aria-valuemin={separator.min}
              aria-valuenow={separator.now}
              className="group absolute inset-y-0 left-0 z-10 w-3 cursor-col-resize"
              onMouseDown={handleResizeStart}
              role="separator"
              tabIndex={0}
            >
              {panelEdge}
            </div>
          )}
          <NodeConfigPanel />
        </div>
      )}

      {/* Mobile: NodeConfigPanel renders the overlay trigger button - only show if trigger exists */}
      {isMobile && hasTriggerNode && <NodeConfigPanel />}
    </div>
  );
};

const WorkflowPage = ({ params }: WorkflowPageProps) => {
  const { workflowId } = use(params);
  return <WorkflowEditor workflowId={workflowId} />;
};

export default WorkflowPage;
