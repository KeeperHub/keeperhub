// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getExecutions, getExecutionLogs, search } = vi.hoisted(() => ({
  getExecutions: vi.fn(),
  getExecutionLogs: vi.fn(),
  search: { value: "" },
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/workflows/wf-1",
  useSearchParams: () => new URLSearchParams(search.value),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useActiveOrganization: () => ({ data: { id: "org-1" } }) },
}));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  api: { workflow: { getExecutions, getExecutionLogs } },
}));

import { WorkflowRuns } from "@/components/workflow/workflow-runs";
import { ApiError } from "@/lib/api-client";
import { RUN_OUTCOME_REASON } from "@/lib/workflow/executor/run-outcome-keys";
import { runPath, runsPath } from "@/lib/workflow/run-links";
import {
  currentWorkflowIdAtom,
  executionLogsAtom,
  selectedExecutionIdAtom,
} from "@/lib/workflow/store";

// Half past a second, so that a length cut to whole seconds is always the same.
const AT = new Date(
  Math.floor(Date.now() / 1000) * 1000 - 59_500
).toISOString();

function run(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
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
    stepCount: 1,
    ranVersion: 12,
    refusals: null,
    skipReason: null,
    waiting: null,
    ...extra,
  };
}

function logsOf(id: string, extra: Record<string, unknown> = {}) {
  return {
    execution: { ...run(id), transactionHashes: [], ...extra },
    logs: [
      {
        id: `${id}-log`,
        executionId: id,
        nodeId: "n1",
        nodeName: `Step of ${id}`,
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
      },
    ],
  };
}

let container: HTMLDivElement;
let root: Root;
let store: ReturnType<typeof createStore>;
const scrollIntoView = vi.fn();

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = function scroll(this: Element) {
    scrollIntoView(this.textContent);
  };
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  getExecutions.mockResolvedValue({
    executions: [run("r2"), run("r1")],
    nextCursor: "older",
    total: 40,
  });
  getExecutionLogs.mockImplementation((id: string) =>
    Promise.resolve(logsOf(id))
  );
  store = createStore();
  store.set(currentWorkflowIdAtom, "wf-1");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  getExecutions.mockReset();
  getExecutionLogs.mockReset();
  scrollIntoView.mockReset();
  vi.useRealTimers();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

const refresh: { current: (() => Promise<void>) | null } = { current: null };

async function open(runId: string | null, isActive = false): Promise<void> {
  search.value = runId === null ? "tab=runs" : `tab=runs&run=${runId}`;
  await act(async () => {
    root.render(
      <Provider store={store}>
        <WorkflowRuns isActive={isActive} onRefreshRef={refresh} />
      </Provider>
    );
  });
  await flush();
}

const notice = (): string | undefined =>
  container.querySelector('[data-testid="linked-run-notice"]')?.textContent ??
  undefined;

describe("run links", () => {
  it("adds the run to the address of the Runs panel, both encoded", () => {
    expect(runsPath("a/b")).toBe("/workflows/a%2Fb?tab=runs");
    expect(runPath("wf", "r&1")).toBe("/workflows/wf?tab=runs&run=r%261");
  });
});

describe("a link to one run", () => {
  it("opens the run in the list, selects it and scrolls to it once", async () => {
    await open("r1");
    expect(container.textContent).toContain("Step of r1");
    expect(container.textContent).not.toContain("Step of r2");
    expect(container.textContent).not.toContain("Linked run");
    expect(store.get(selectedExecutionIdAtom)).toBe("r1");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.calls[0][0]).toContain("Run #39");
  });

  it("stays selected when another run is still running", async () => {
    getExecutions.mockResolvedValue({
      executions: [run("r2", { status: "running" }), run("r1")],
      nextCursor: null,
      total: 2,
    });
    await open("r1");
    expect(store.get(selectedExecutionIdAtom)).toBe("r1");
  });

  it("shows an older run above the list, opened", async () => {
    await open("old-1");
    const cards = container.textContent ?? "";
    expect(cards.indexOf("Linked run")).toBeGreaterThanOrEqual(0);
    expect(cards.indexOf("Linked run")).toBeLessThan(cards.indexOf("Run #40"));
    expect(cards).toContain("Step of old-1");
    expect(store.get(selectedExecutionIdAtom)).toBe("old-1");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(notice()).toBeUndefined();
    // Its steps come with it: nothing asks for them twice.
    expect(getExecutionLogs).toHaveBeenCalledTimes(1);
    expect(store.get(executionLogsAtom)).toHaveProperty("n1");
  });

  it("shows how an older run started, as the list does", async () => {
    getExecutionLogs.mockResolvedValue(
      logsOf("old-1", {
        startState: "started",
        trigger: "block",
        blockNumber: 26_688_466,
        sourceAt: new Date(Date.parse(AT) - 12_300).toISOString(),
        executionStartedAt: new Date(Date.parse(AT) + 12_000).toISOString(),
        startupMs: 12_300,
        triggerDelayMs: 300,
        queueMs: 2000,
        runnerStartMs: 10_000,
        pickedUpAt: new Date(Date.parse(AT) + 2000).toISOString(),
        lowLatencyFallbackReason: "none_free",
        lowLatencySetting: true,
        executionMs: 900,
        startType: "standard",
      })
    );
    await open("old-1");
    expect(container.textContent).toContain("Triggered by block 26,688,466");
    expect(container.textContent).toContain("Startup12s");
    const pill = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Standard latency, show startup of the linked run"]'
    );
    await act(async () => {
      pill?.click();
    });
    expect(container.textContent).toContain("no warm runner was available");
    const parts =
      container.querySelector('[data-testid="run-startup"]')?.textContent ?? "";
    expect(parts).not.toContain("Not recorded");
    expect(parts).toMatch(/Queue\S+2s/);
    expect(parts).toMatch(/Runner start\S+10s$/);
  });

  it.each([
    ["the list is empty", []],
    ["a new run started since", [run("r3")]],
  ])("goes away when all runs are cleared and %s", async (_, executions) => {
    await open("old-1");
    expect(container.textContent).toContain("Linked run");
    getExecutions.mockResolvedValue({
      executions,
      nextCursor: null,
      total: executions.length,
    });
    getExecutionLogs.mockResolvedValue(logsOf("old-1", { deletedAt: AT }));
    // The panel's Clear All asks for this after it deleted them.
    await act(async () => {
      await refresh.current?.();
    });
    expect(notice()).toBe("This run was not found");
    expect(container.textContent).not.toContain("Step of old-1");
  });

  it("is not read again when the list only gets shorter", async () => {
    vi.useFakeTimers();
    await open("old-1", true);
    const before = getExecutionLogs.mock.calls.length;
    getExecutions.mockResolvedValue({
      executions: [run("r2"), run("r1")],
      nextCursor: "older",
      total: 39,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4200);
    });
    expect(getExecutionLogs).toHaveBeenCalledTimes(before);
  });

  it("opens the group of a run that waits", async () => {
    const waiting = {
      status: "skipped",
      error: RUN_OUTCOME_REASON.waiting,
      skipReason: "bundle-waiting",
      waiting: {
        notBefore: 1_796_126_400,
        firstAllowedBlock: 2,
        latestBlock: 1,
        sendAheadBlocks: 2,
      },
    };
    getExecutions.mockResolvedValue({
      executions: [run("w2", waiting), run("w1", waiting)],
      nextCursor: null,
      total: 2,
    });
    await open("w1");
    expect(
      container.querySelector('[data-testid="waiting-run-details"]')
    ).not.toBeNull();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "does not exist",
      () => Promise.reject(new ApiError(404, "Execution not found")),
    ],
    [
      "belongs to another workflow",
      () => Promise.resolve(logsOf("x", { workflowId: "wf-2" })),
    ],
    ["was deleted", () => Promise.resolve(logsOf("x", { deletedAt: AT }))],
  ])(
    "says not found, and nothing about the run, when it %s",
    async (_, answer) => {
      getExecutionLogs.mockImplementation(answer);
      await open("x");
      expect(notice()).toBe("This run was not found");
      expect(container.textContent).not.toContain("Step of x");
      expect(container.textContent).not.toContain("Linked run");
      expect(container.textContent).toContain("Run #40");
      expect(store.get(selectedExecutionIdAtom)).toBeNull();
    }
  );

  it("keeps the steps of another workflow's run off the canvas", async () => {
    getExecutionLogs.mockResolvedValue(logsOf("x", { workflowId: "wf-2" }));
    // Still selected from the other workflow.
    store.set(selectedExecutionIdAtom, "x");
    await open("x");
    expect(store.get(executionLogsAtom)).toEqual({});
  });

  it("does not ask the server for an id that no run can have", async () => {
    await open("..%2F..%2Fuser");
    expect(notice()).toBe("This run was not found");
    expect(getExecutionLogs).not.toHaveBeenCalled();
  });

  it("says so above an empty list too", async () => {
    getExecutions.mockResolvedValue({
      executions: [],
      nextCursor: null,
      total: 0,
    });
    getExecutionLogs.mockRejectedValue(
      new ApiError(404, "Execution not found")
    );
    await open("x");
    expect(notice()).toBe("This run was not found");
    expect(container.textContent).toContain("No runs yet");
  });

  it("offers another try when loading fails", async () => {
    getExecutionLogs.mockRejectedValueOnce(new ApiError(500, "down"));
    await open("old-1");
    expect(notice()).toContain("could not be loaded");
    const again = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again"
    );
    let answer: (value: unknown) => void = () => undefined;
    getExecutionLogs.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      })
    );
    await act(async () => {
      again?.click();
    });
    expect(again?.textContent).toBe("Loading...");
    expect(again?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      again?.click();
    });
    expect(getExecutionLogs).toHaveBeenCalledTimes(2);
    answer(logsOf("old-1"));
    await flush();
    expect(notice()).toBeUndefined();
    expect(container.textContent).toContain("Step of old-1");
  });

  it("does not open it again when the panel is shown again", async () => {
    await open("r1");
    act(() => root.unmount());
    root = createRoot(container);
    await open("r1");
    expect(container.textContent).not.toContain("Step of r1");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("keeps an older run that still runs current", async () => {
    vi.useFakeTimers();
    getExecutionLogs.mockResolvedValue(
      logsOf("old-1", { status: "running", completedAt: null, duration: null })
    );
    await open("old-1", true);
    getExecutionLogs.mockResolvedValue(logsOf("old-1"));
    const before = getExecutionLogs.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(getExecutionLogs.mock.calls.length).toBeGreaterThan(before);
    const settled = getExecutionLogs.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(getExecutionLogs.mock.calls.length).toBe(settled);
  });

  it("changes nothing without a link", async () => {
    await open(null);
    expect(getExecutionLogs).not.toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
