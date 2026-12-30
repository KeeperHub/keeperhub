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
vi.mock(
  "@/lib/workflow/nodes/for-each/iteration-grouping",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/lib/workflow/nodes/for-each/iteration-grouping")
      >();
    return {
      ...actual,
      iterationsLengthMs: vi.fn(actual.iterationsLengthMs),
      groupLogsByIteration: vi.fn(actual.groupLogsByIteration),
    };
  }
);

import { WorkflowRuns } from "@/components/workflow/workflow-runs";
import {
  groupLogsByIteration,
  iterationsLengthMs,
} from "@/lib/workflow/nodes/for-each/iteration-grouping";
import { currentWorkflowIdAtom } from "@/lib/workflow/store";

const at = (second: number): string =>
  new Date(1_796_000_000_000 + second * 1000).toISOString();

function step(
  nodeId: string,
  [start, end]: [number, number],
  iterationIndex: number | null,
  loop = "loop"
): object {
  return {
    id: `${nodeId}-${iterationIndex}`,
    executionId: "r1",
    nodeId,
    nodeName: nodeId,
    nodeType: nodeId.endsWith("loop") ? "For Each" : "web3/check-balance",
    status: "success",
    input: {},
    output: {},
    error: null,
    startedAt: at(start),
    completedAt: at(end),
    duration: "7",
    iterationIndex,
    forEachNodeId: iterationIndex === null ? null : loop,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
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
        startedAt: at(0),
        completedAt: at(60),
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
  vi.clearAllMocks();
});

async function openRun(): Promise<void> {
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
}

const row = (name: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes(name)
  );

/** A row's text without the time a step began, which depends on the time zone. */
const rowText = (name: string): string | undefined =>
  row(name)?.textContent?.replace(/\d{2}:\d{2}:\d{2}/, "");

const TITLE = '[title="<1ms"]';

describe("a loop in the Runs panel", () => {
  it("shows <1ms on the row of a loop that took less", async () => {
    getExecutionLogs.mockResolvedValue({
      execution: { id: "r1", status: "error", transactionHashes: [] },
      logs: [step("loop", [0, 0], null), step("read", [1, 1], 0)],
    });
    await openRun();
    expect(rowText("loop")).toBe("loopSuccess<1ms");
    expect(row("loop")?.querySelector(TITLE)).not.toBeNull();
  });

  it("shows <1ms for an iteration and a step that took less", async () => {
    getExecutionLogs.mockResolvedValue({
      execution: { id: "r1", status: "error", transactionHashes: [] },
      logs: [
        step("loop", [0, 0], null),
        { ...step("read", [1, 1], 0), duration: "0" },
        step("send", [2, 5], 1),
      ],
    });
    await openRun();
    for (const name of ["loop", "Iteration 1"]) {
      await act(async () => {
        row(name)?.click();
      });
    }
    expect(row("Iteration 1")?.textContent).toBe("Iteration 1<1ms");
    expect(row("Iteration 1")?.querySelector(TITLE)).not.toBeNull();
    expect(rowText("read")).toBe("readSuccess<1ms");
    expect(row("read")?.textContent).toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(row("read")?.querySelector(TITLE)).not.toBeNull();
    expect(row("Iteration 2")?.textContent).toBe("Iteration 23s");
  });

  it("does not measure the loop again when the panel only renders again", async () => {
    getExecutionLogs.mockResolvedValue({
      execution: { id: "r1", status: "error", transactionHashes: [] },
      logs: [
        step("loop", [0, 0], null),
        step("inner loop", [1, 1], 0),
        { ...step("read", [2, 5], 0, "inner loop"), id: "read-0" },
      ],
    });
    await openRun();
    for (const name of ["loop", "Iteration 1", "inner loop"]) {
      await act(async () => {
        row(name)?.click();
      });
    }
    vi.mocked(iterationsLengthMs).mockClear();
    vi.mocked(groupLogsByIteration).mockClear();
    // Opens the step itself, which renders the whole panel again.
    const before = container.textContent;
    await act(async () => {
      row("inner loop")?.click();
    });
    expect(container.textContent).not.toBe(before);
    expect(iterationsLengthMs).not.toHaveBeenCalled();
    expect(groupLogsByIteration).not.toHaveBeenCalled();
  });

  it("shows the time from its first step's start to its last step's end", async () => {
    getExecutionLogs.mockResolvedValue({
      execution: { id: "r1", status: "error", transactionHashes: [] },
      logs: [
        step("loop", [0, 0], null),
        step("read", [1, 3], 0),
        step("send", [13, 15], 0),
        step("read", [16, 18], 1),
        step("send", [18, 39], 1),
      ],
    });
    await openRun();
    expect(row("loop")?.textContent).toContain("38s");
    await act(async () => {
      row("loop")?.click();
    });
    expect(row("Iteration 1")?.textContent).toContain("14s");
    expect(row("Iteration 2")?.textContent).toContain("23s");
  });

  it.each([
    ["parallel", "Iteration 1", "inner loopSuccess", "Iteration 1"],
    ["sequential", "Iteration 12s", "inner loopSuccess1s", "Iteration 11s"],
  ])(
    "with %s iterations and a loop inside, shows only times it knows",
    async (concurrency, iteration, innerLoop, innerIteration) => {
      getExecutionLogs.mockResolvedValue({
        execution: { id: "r1", status: "error", transactionHashes: [] },
        logs: [
          { ...step("loop", [0, 0], null), input: { concurrency } },
          { ...step("inner loop", [1, 1], 0), id: "inner-0" },
          { ...step("read", [2, 3], 0, "inner loop"), id: "read-0" },
          { ...step("inner loop", [4, 4], 1), id: "inner-1" },
          { ...step("read", [5, 13], 0, "inner loop"), id: "read-1" },
        ],
      });
      await openRun();
      expect(row("loop")?.textContent).toContain("12s");
      await act(async () => {
        row("loop")?.click();
      });
      expect(row("Iteration 1")?.textContent).toBe(iteration);
      await act(async () => {
        row("Iteration 1")?.click();
      });
      expect(rowText("inner loop")).toBe(innerLoop);
      await act(async () => {
        row("inner loop")?.click();
      });
      const inner = [...container.querySelectorAll("button")].filter((button) =>
        button.textContent?.startsWith("Iteration 1")
      );
      expect(inner[1]?.textContent).toBe(innerIteration);
      // A loop's steps move in once, however deep they are.
      await act(async () => {
        inner[1]?.click();
      });
      for (const name of ["inner loop", "read"]) {
        expect(row(name)?.className, name).toContain("pl-19.5");
      }
      expect(row("loop")?.className).toContain("pl-12.5");
    }
  );

  it("shows on the closed loop and iteration that a loop inside failed", async () => {
    getExecutionLogs.mockResolvedValue({
      execution: { id: "r1", status: "error", transactionHashes: [] },
      logs: [
        step("loop", [0, 0], null),
        step("inner loop", [1, 1], 0),
        { ...step("read", [2, 3], 0, "inner loop"), status: "error" },
      ],
    });
    await openRun();
    expect(row("loop")?.textContent).toContain("Failed");
    await act(async () => {
      row("loop")?.click();
    });
    expect(row("Iteration 1")?.querySelectorAll("svg")).toHaveLength(2);
  });
});
