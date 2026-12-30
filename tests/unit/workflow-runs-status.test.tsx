// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getExecutions, getExecutionLogs } = vi.hoisted(() => ({
  getExecutions: vi.fn(),
  getExecutionLogs: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/workflows/wf-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useActiveOrganization: () => ({ data: { id: "org-1" } }) },
}));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  api: { workflow: { getExecutions, getExecutionLogs } },
}));

import { WorkflowRuns } from "@/components/workflow/workflow-runs";
import { currentWorkflowIdAtom } from "@/lib/workflow/store";

const AT = new Date(Date.now() - 60_000).toISOString();
const STEP = {
  id: "log-1",
  executionId: "r1",
  nodeId: "n1",
  nodeName: "Check balance",
  nodeType: "web3/write-contract",
  status: "error",
  input: {},
  output: null as unknown,
  error: "reverted",
  startedAt: AT,
  completedAt: AT,
  duration: "120",
  iterationIndex: null,
  forEachNodeId: null,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  });
  getExecutions.mockResolvedValue({
    executions: [
      {
        id: "r1",
        workflowId: "wf-1",
        status: "error",
        error: null,
        errorCategory: null,
        errorCode: null,
        startedAt: AT,
        completedAt: AT,
        duration: "900",
        stepCount: 1,
        ranVersion: null,
      },
    ],
    nextCursor: null,
    total: 1,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function openRun(step: typeof STEP): Promise<HTMLButtonElement> {
  getExecutionLogs.mockResolvedValue({
    execution: { id: "r1", status: "error", transactionHashes: [] },
    logs: [step],
  });
  const store = createStore();
  store.set(currentWorkflowIdAtom, "wf-1");
  await act(async () => {
    root.render(
      <Provider store={store}>
        <WorkflowRuns />
      </Provider>
    );
  });
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('button[aria-label^="Steps of run"]')
      ?.click();
  });
  const button = [...container.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes("Check balance")
  );
  if (!button) {
    throw new Error("the step is not shown");
  }
  return button;
}

async function focusByKeyboard(button: HTMLButtonElement): Promise<string> {
  const matches = button.matches.bind(button);
  vi.spyOn(button, "matches").mockImplementation(
    (selector) => selector === ":focus-visible" || matches(selector)
  );
  await act(async () => {
    button.focus();
  });
  return document.querySelector('[role="tooltip"]')?.textContent ?? "";
}

describe("the status of a step in the Runs panel", () => {
  it("is explained when the step gets the keyboard focus, and named for screen readers", async () => {
    const button = await openRun(STEP);
    expect(button.querySelector(".sr-only")?.textContent).toBe("Failed");
    expect(await focusByKeyboard(button)).toBe("FailedExpand for the error.");
    await act(async () => {
      button.blur();
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("shows a bundle outcome's label once, with its sentence", async () => {
    const button = await openRun({
      ...STEP,
      status: "success",
      error: null as unknown as string,
      output: {
        success: true,
        included: false,
        route: "bundle",
        notIncludedReason: "not-picked",
      },
    });
    expect(button.querySelector(".sr-only")).toBeNull();
    const text = await focusByKeyboard(button);
    expect(text).toMatch(/^Not includedThis step's bundle was not seen/);
  });
});
