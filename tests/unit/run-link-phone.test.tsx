// @vitest-environment jsdom
// A link to one run on the workflow page: the phone overlay, and going back to it.
import { createStore, Provider } from "jotai";
import { act, type ComponentType, Fragment, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { deleteExecutions, getExecutions, getExecutionLogs, page, overlay } =
  vi.hoisted(() => ({
    deleteExecutions: vi.fn(),
    getExecutions: vi.fn(),
    getExecutionLogs: vi.fn(),
    page: { isMobile: true, query: "" },
    overlay: { open: vi.fn(), push: vi.fn(), closeAll: vi.fn() },
  }));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/workflows/wf-1",
  useSearchParams: () => new URLSearchParams(page.query),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useActiveOrganization: () => ({ data: { id: "org-1" } }) },
}));
vi.mock("@/hooks/use-mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mobile")>()),
  useIsMobile: () => page.isMobile,
}));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  api: { workflow: { deleteExecutions, getExecutions, getExecutionLogs } },
}));
vi.mock("@/components/overlays/overlay-provider", () => ({
  useOverlay: () => overlay,
  useOverlayActions: () => overlay,
}));
// The parts of the overlay other than the Runs tab.
vi.mock("@/components/overlays/overlay-header", () => ({
  SmartOverlayHeader: () => null,
}));
vi.mock("@/components/failure-alerts/workflow-failure-alerts", () => ({
  WorkflowFailureAlerts: () => null,
}));
vi.mock("@/components/workflow/version-history-content", () => ({
  VersionHistoryContent: () => null,
}));
vi.mock("@/components/workflow/config/trigger-config", () => ({
  TriggerConfig: () => null,
}));
vi.mock("@/components/workflow/config/action-grid", () => ({
  ActionGrid: () => null,
}));
vi.mock("@/components/workflow/config/action-config", () => ({
  ActionConfig: () => null,
}));

import { ConfigurationOverlay } from "@/components/overlays/configuration-overlay";
import { PanelInner } from "@/components/workflow/node-config-panel";
import { useRunLink } from "@/components/workflow/use-run-link";
import {
  currentWorkflowIdAtom,
  isWorkflowOwnerAtom,
  openedRunLinkAtom,
  propertiesPanelActiveTabAtom,
} from "@/lib/workflow/store";

const AT = new Date(Date.now() - 60_000).toISOString();
const RUN = {
  id: "old-1",
  workflowId: "wf-1",
  userId: "u-1",
  status: "success",
  error: null,
  errorType: null,
  errorCategory: null,
  errorCode: null,
  startedAt: AT,
  completedAt: AT,
  duration: "900",
  transactionHashes: [],
};
const STEP = {
  id: "log-1",
  executionId: "old-1",
  nodeId: "n1",
  nodeName: "Step of old-1",
  nodeType: "web3/check-balance",
  status: "success",
  input: {},
  output: {},
  error: null,
  startedAt: AT,
  completedAt: AT,
  duration: "120",
  iterationIndex: null,
  forEachNodeId: null,
};

let container: HTMLDivElement;
let root: Root;
let store: ReturnType<typeof createStore>;
/** StrictMode runs every effect twice, as in development. */
let Mode: typeof StrictMode | typeof Fragment;

/** The workflow page, with the overlay it opened. */
function Page({ workflowId }: { workflowId: string }) {
  const [Shown, setShown] = useState<ComponentType<{
    overlayId: string;
  }> | null>(null);
  overlay.open.mockImplementation((component) => setShown(() => component));
  useRunLink(workflowId);
  return Shown && <Shown overlayId="o1" />;
}

async function show(
  workflowId: string | null,
  loadedId = workflowId
): Promise<void> {
  page.query = workflowId === "wf-1" ? "tab=runs&run=old-1" : "";
  store.set(currentWorkflowIdAtom, loadedId);
  await act(async () => {
    root.render(
      <Mode>
        <Provider store={store}>
          {workflowId && <Page workflowId={workflowId} />}
        </Provider>
      </Mode>
    );
  });
  await settle();
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Element.prototype.scrollIntoView = vi.fn();
  page.isMobile = true;
  Mode = Fragment;
  getExecutions.mockResolvedValue({
    executions: [],
    nextCursor: null,
    total: 0,
  });
  getExecutionLogs.mockResolvedValue({ execution: RUN, logs: [STEP] });
  store = createStore();
  store.set(isWorkflowOwnerAtom, true);
  store.set(propertiesPanelActiveTabAtom, "runs");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("a link to one run on a phone", () => {
  it("opens the overlay once, with the run opened in it", async () => {
    await show("wf-1");
    expect(overlay.open).toHaveBeenCalledTimes(1);
    expect(overlay.open.mock.calls[0][0]).toBe(ConfigurationOverlay);
    expect(container.textContent).toContain("Linked run");
    expect(container.textContent).toContain("Step of old-1");
    await show("wf-1");
    expect(overlay.open).toHaveBeenCalledTimes(1);
  });

  it("opens the overlay once in development", async () => {
    Mode = StrictMode;
    await show("wf-1");
    expect(overlay.open).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Step of old-1");
  });

  it("opens no overlay on a wide screen", async () => {
    page.isMobile = false;
    await show("wf-1");
    expect(overlay.open).not.toHaveBeenCalled();
  });

  it("opens no overlay while another workflow is still loaded", async () => {
    await show("wf-1", "wf-2");
    expect(overlay.open).not.toHaveBeenCalled();
  });

  it("opens no second overlay when the phone is turned and back", async () => {
    await show("wf-1");
    page.isMobile = false;
    await show("wf-1");
    page.isMobile = true;
    await show("wf-1");
    expect(overlay.open).toHaveBeenCalledTimes(1);
  });

  it("goes away when Clear All deletes the runs", async () => {
    await show("wf-1");
    getExecutionLogs.mockResolvedValue({
      execution: { ...RUN, deletedAt: AT },
      logs: [],
    });
    await act(async () => {
      container.querySelector(".lucide-eraser")?.closest("button")?.click();
    });
    await act(async () => {
      await overlay.push.mock.calls[0][1].onConfirm();
    });
    expect(deleteExecutions).toHaveBeenCalledWith("wf-1");
    expect(container.textContent).toContain("This run was not found");
  });
});

describe("a link to one run on a wide screen", () => {
  it("goes away when the panel's Clear All deletes the runs", async () => {
    page.query = "tab=runs&run=old-1";
    store.set(currentWorkflowIdAtom, "wf-1");
    await act(async () => {
      root.render(
        <Provider store={store}>
          <PanelInner />
        </Provider>
      );
    });
    await settle();
    expect(container.textContent).toContain("Step of old-1");
    getExecutionLogs.mockResolvedValue({
      execution: { ...RUN, deletedAt: AT },
      logs: [],
    });
    const click = (text: string) =>
      act(async () => {
        [...document.querySelectorAll("button")]
          .findLast((button) => button.textContent?.trim() === text)
          ?.click();
      });
    await click("Clear All");
    await click("Delete");
    await settle();
    expect(deleteExecutions).toHaveBeenCalledWith("wf-1");
    expect(container.textContent).toContain("This run was not found");
  });
});

describe("leaving the workflow", () => {
  it.each([
    ["another page", null, Fragment],
    ["another workflow", "wf-2", Fragment],
    ["another page, in development,", null, StrictMode],
    ["another workflow, in development,", "wf-2", StrictMode],
  ])("to %s and going back opens the run again", async (_, other, mode) => {
    Mode = mode;
    await show("wf-1");
    expect(store.get(openedRunLinkAtom)).toBe("old-1");
    await show(other);
    await show("wf-1");
    expect(overlay.open).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Step of old-1");
  });
});
