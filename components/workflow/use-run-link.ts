"use client";

import { useAtomValue, useSetAtom } from "jotai";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";
import {
  CONFIGURATION_OVERLAY_OPTIONS,
  ConfigurationOverlay,
} from "@/components/overlays/configuration-overlay";
import { useOverlayActions } from "@/components/overlays/overlay-provider";
import { useIsMobile } from "@/hooks/use-mobile";
import { RUN_LINK_PARAM } from "@/lib/workflow/run-links";
import { currentWorkflowIdAtom, openedRunLinkAtom } from "@/lib/workflow/store";

/** What the workflow page does for a `?run=` link; the Runs panel opens the run. */
export function useRunLink(workflowId: string): void {
  const isMobile = useIsMobile();
  const { open } = useOverlayActions();
  const currentWorkflowId = useAtomValue(currentWorkflowIdAtom);
  const setOpenedRunLink = useSetAtom(openedRunLinkAtom);
  const runId = useSearchParams()?.get(RUN_LINK_PARAM) ?? null;

  // On phones the panel is an overlay, so the link opens it, once per visit to the workflow.
  const openedOverlayRef = useRef<{
    workflowId: string;
    runId: string;
  } | null>(null);
  useEffect(() => {
    if (openedOverlayRef.current?.workflowId !== workflowId) {
      openedOverlayRef.current = null;
    }
    if (
      isMobile &&
      runId &&
      currentWorkflowId === workflowId &&
      openedOverlayRef.current?.runId !== runId
    ) {
      openedOverlayRef.current = { workflowId, runId };
      open(ConfigurationOverlay, {}, CONFIGURATION_OVERLAY_OPTIONS);
    }
  }, [isMobile, runId, currentWorkflowId, workflowId, open]);

  // The atom outlives this page, so leaving the workflow forgets the link: going back opens the run again.
  useEffect(
    () => () => setOpenedRunLink(null),
    [workflowId, setOpenedRunLink]
  );
}
