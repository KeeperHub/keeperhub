"use client";

import { useReactFlow, useStoreApi } from "@xyflow/react";
import { useAtomValue, useSetAtom, useStore } from "jotai";
import { usePathname } from "next/navigation";
import { useCallback } from "react";
import {
  CONFIGURATION_OVERLAY_OPTIONS,
  ConfigurationOverlay,
} from "@/components/overlays/configuration-overlay";
import { useOverlayActions } from "@/components/overlays/overlay-provider";
import {
  BELOW_LG_QUERY,
  mediaQueryMatches,
  useIsMobile,
} from "@/hooks/use-mobile";
import { panToClearSidePanel } from "@/lib/workflow/editor/side-panel-state";
import {
  isPanelAnimatingAtom,
  isSidebarCollapsedAtom,
  selectedNodeAtom,
  type WorkflowNode,
} from "@/lib/workflow/store";

// Steps are 192px square (w-48 h-48).
export const STEP_SIZE = 192;

function tabletPanelWidthPx(): number {
  const value = getComputedStyle(document.documentElement).getPropertyValue(
    "--editor-panel-tablet-width"
  );
  return Number.parseFloat(value) || 0;
}

/**
 * Shows the selected step's settings: the side panel from md up, the
 * Configuration sheet on phones, which have no side panel. Pass a step that
 * was just added to centre it, so it is in view once the sheet is closed.
 */
export function useShowStepSettings(): (newStep?: WorkflowNode) => void {
  const isMobile = useIsMobile();
  const pathname = usePathname();
  const { open, isOpen } = useOverlayActions();
  const { getNode, getViewport, getZoom, setCenter, setViewport } =
    useReactFlow();
  const flowStore = useStoreApi();
  const jotaiStore = useStore();
  const isSidebarCollapsed = useAtomValue(isSidebarCollapsedAtom);
  const setSidebarCollapsed = useSetAtom(isSidebarCollapsedAtom);
  const setIsPanelAnimating = useSetAtom(isPanelAnimatingAtom);

  return useCallback(
    (newStep?: WorkflowNode) => {
      if (!isMobile) {
        if (isSidebarCollapsed) {
          setIsPanelAnimating(true);
          setSidebarCollapsed(false);
          setTimeout(() => setIsPanelAnimating(false), 350);
        }
        // From md to lg the panel lies over the canvas: pan the step out from under it.
        if (mediaQueryMatches(BELOW_LG_QUERY)) {
          const selectedId = jotaiStore.get(selectedNodeAtom);
          const step = newStep ?? (selectedId ? getNode(selectedId) : undefined);
          const viewport = getViewport();
          const x = step
            ? panToClearSidePanel({
                stepLeft: step.position.x,
                stepWidth: step.measured?.width ?? STEP_SIZE,
                viewport,
                canvasWidth: flowStore.getState().width,
                coverPx: tabletPanelWidthPx(),
              })
            : null;
          if (x !== null) {
            setViewport({ ...viewport, x }, { duration: 300 });
          }
        }
        return;
      }
      // The home page canvas has no settings to show.
      if (!pathname.startsWith("/workflows/")) {
        return;
      }
      if (newStep) {
        setCenter(
          newStep.position.x + STEP_SIZE / 2,
          newStep.position.y + STEP_SIZE / 2,
          { zoom: getZoom(), duration: 300 }
        );
      }
      // The taps of a double tap each land here; reopening would remount it
      if (isOpen(ConfigurationOverlay)) {
        return;
      }
      // The sheet takes over: focus left on the canvas (a step's +) would
      // let Escape reselect that step
      const focused = document.activeElement;
      if (focused instanceof HTMLElement || focused instanceof SVGElement) {
        focused.blur();
      }
      open(ConfigurationOverlay, {}, CONFIGURATION_OVERLAY_OPTIONS);
    },
    [
      isMobile,
      isSidebarCollapsed,
      jotaiStore,
      getNode,
      getViewport,
      setViewport,
      flowStore,
      setIsPanelAnimating,
      setSidebarCollapsed,
      pathname,
      setCenter,
      getZoom,
      open,
      isOpen,
    ]
  );
}
