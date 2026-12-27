// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getExecutions, getExecutionLogs, lock, member } = vi.hoisted(() => ({
  getExecutions: vi.fn(),
  getExecutionLogs: vi.fn(),
  lock: {
    isPlanKnown: true,
    hasBilling: true,
    locked: false,
    feature: undefined,
  },
  member: { isOwner: true },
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
vi.mock("@/lib/hooks/use-organization", () => ({
  useActiveMember: () => member,
}));
vi.mock("@/hooks/use-features", () => ({ useFeatureLock: () => lock }));
vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  api: { workflow: { getExecutions, getExecutionLogs } },
}));

import { WorkflowRuns } from "@/components/workflow/workflow-runs";
import {
  currentWorkflowIdAtom,
  focusStartupLatencyAtom,
  isWorkflowOwnerAtom,
  isWorkflowViewerAtom,
  nodesAtom,
  previewVersionAtom,
  propertiesPanelActiveTabAtom,
  selectedNodeAtom,
  type WorkflowNode,
  workflowDeletedAtAtom,
} from "@/lib/workflow/store";

const CREATED = Date.now() - 60_000;
const at = (ms: number): string => new Date(CREATED + ms).toISOString();

const STARTED = {
  id: "run-1",
  workflowId: "wf-1",
  status: "success",
  error: null,
  errorCategory: null,
  errorCode: null,
  startedAt: at(0),
  completedAt: at(31_900),
  duration: "900",
  stepCount: 1,
  ranVersion: 7,
  refusals: null,
  skipReason: null,
  waiting: null,
  startState: "started",
  trigger: "schedule",
  blockNumber: null,
  sourceAt: at(-2000),
  pickedUpAt: at(1000),
  executionStartedAt: at(31_000),
  startupMs: 33_000,
  triggerDelayMs: 2000,
  queueMs: 1000,
  runnerStartMs: 30_000,
  executionMs: 900,
  startType: "standard",
  lowLatencyFallbackReason: "not_requested",
  lowLatencySetting: false,
};
const WAITING = {
  status: "running",
  completedAt: null,
  duration: null,
  stepCount: 0,
  startState: "waiting",
  executionStartedAt: null,
  startupMs: null,
  runnerStartMs: null,
  executionMs: null,
  startType: null,
  lowLatencyFallbackReason: null,
};
const LOGS = [
  {
    id: "log-1",
    executionId: "run-1",
    nodeId: "a",
    nodeName: "Check balance",
    nodeType: "web3/check-balance",
    status: "success",
    input: {},
    output: { balance: "1" },
    error: null,
    startedAt: at(31_000),
    completedAt: at(31_900),
    duration: "900",
    iterationIndex: null,
    forEachNodeId: null,
  },
];
const TRIGGER = {
  id: "trigger-1",
  position: { x: 0, y: 0 },
  data: {
    type: "trigger",
    config: { triggerType: "Schedule", scheduleCron: "0 23 * * *" },
  },
} as unknown as WorkflowNode;

let container: HTMLDivElement;
let root: Root;
let store: ReturnType<typeof createStore>;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  // An open tooltip measures itself; jsdom cannot.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  Object.assign(lock, { isPlanKnown: true, hasBilling: true, locked: false });
  member.isOwner = true;
  store = createStore();
  store.set(currentWorkflowIdAtom, "wf-1");
  store.set(nodesAtom, [TRIGGER]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function show(
  overrides: Record<string, unknown> = {},
  logs: unknown[] = LOGS
): Promise<void> {
  const execution = { ...STARTED, ...overrides };
  getExecutions.mockResolvedValue({
    executions: [execution],
    nextCursor: null,
    total: 1,
  });
  getExecutionLogs.mockResolvedValue({ execution, logs });
  await act(async () => {
    root.render(
      <Provider store={store}>
        <WorkflowRuns />
      </Provider>
    );
  });
  await flush();
}

function button(name: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((candidate) =>
    (candidate.getAttribute("aria-label") ?? candidate.textContent)?.startsWith(
      name
    )
  );
}

async function press(name: string): Promise<void> {
  expect(button(name), name).toBeDefined();
  await act(async () => {
    button(name)?.click();
  });
  await flush();
}

const startup = (): HTMLElement | null =>
  container.querySelector('[data-testid="run-startup"]');

const offer = (): HTMLElement | null =>
  container.querySelector('[data-testid="startup-offer"]');

describe("an opened run", () => {
  it("shows the cause, a closed Startup and the steps", async () => {
    await show();
    await press("Steps of run #1");
    expect(
      container.querySelector('[data-testid="run-cause"]')?.textContent
    ).toMatch(/^Triggered by schedule · \w{3} \d/);
    expect(button("Startup")?.textContent).toBe("Startup33s");
    expect(button("Startup")?.getAttribute("aria-expanded")).toBe("false");
    expect(startup()).toBeNull();
    expect(button("Execution")?.textContent).toBe("Execution900ms");
    expect(container.textContent).toContain("Check balance");

    await press("Startup");
    expect(startup()?.textContent).toContain(
      "Startup latencyStandardLow latency was off, so this run used a new runner. Learn more"
    );
    await press("Execution");
    expect(container.textContent).not.toContain("Check balance");
  });

  it("holds Execution at the last step's end while its transactions are checked", async () => {
    vi.useFakeTimers({ now: Date.parse(at(37_000)) });
    try {
      const running = { status: "running", completedAt: null, duration: null };
      const sent = {
        ...LOGS[0],
        completedAt: at(36_000),
        output: { transactionHash: `0x${"ab".repeat(32)}`, chainId: 1 },
      };
      await show({ ...running, executionMs: null }, [sent]);
      const advance = async (ms: number): Promise<void> => {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      };
      await advance(0);
      expect(button("Execution")?.textContent).toMatch(/^Execution5s/);
      await press("Startup");
      await advance(60_000);
      expect(button("Execution")?.textContent).toMatch(/^Execution5s/);
      expect(container.textContent).toContain("Checking transactions");
      await press("Execution");
      expect(container.textContent).toContain("Checking transactions");
      // The line has gone by then; the time still stands.
      await advance(180_000);
      expect(container.textContent).not.toContain("Checking transactions");
      expect(button("Execution")?.textContent).toMatch(/^Execution5s/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not say that a run that never started has no steps", async () => {
    await show(
      {
        ...WAITING,
        status: "cancelled",
        completedAt: at(300_000),
        startState: "never_started",
      },
      []
    );
    await press("Steps of run #1");
    expect(startup()).not.toBeNull();
    expect(container.textContent).toContain("Never started");
    expect(container.textContent).not.toContain("No steps recorded");
  });

  it("keeps the Execution heading of a failed run without step details", async () => {
    await show({ status: "error", error: "Reverted" }, []);
    await press("Steps of run #1");
    expect(button("Execution")?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("No steps recorded");
  });

  it("opens Startup from the latency pill, and closes it with the run", async () => {
    await show();
    await press("Standard latency, show startup of run #1");
    expect(startup()).not.toBeNull();
    await press("Steps of run #1");
    await press("Steps of run #1");
    expect(startup()).toBeNull();
  });

  it("hides steps that load before the list knows that the run started", async () => {
    await show(WAITING, LOGS);
    expect(container.textContent).toContain("Not yet");
    expect(container.textContent).not.toContain("Check balance");
  });

  it("names the schedule's zone, but not of an old version on the canvas", async () => {
    store.set(nodesAtom, [
      {
        ...TRIGGER,
        data: {
          ...TRIGGER.data,
          config: {
            ...TRIGGER.data.config,
            scheduleTimezone: "Pacific/Kiritimati",
          },
        },
      },
    ]);
    await show();
    await press("Steps of run #1");
    expect(button("Triggered by schedule")).toBeDefined();
    act(() => store.set(previewVersionAtom, 3));
    expect(button("Triggered by schedule")).toBeUndefined();
  });

  it("keeps Startup open when the run starts", async () => {
    await show(WAITING, []);
    expect(button("Steps of run #1, pending")).toBeDefined();
    expect(startup()?.textContent).toContain("Runner start");
    expect(button("Execution")).toBeUndefined();
    expect(container.textContent).toContain("Not yet");

    const execution = { ...STARTED };
    getExecutions.mockResolvedValue({
      executions: [execution],
      nextCursor: null,
      total: 1,
    });
    await act(async () => {
      root.render(
        <Provider store={store}>
          <WorkflowRuns isActive />
        </Provider>
      );
    });
    // The panel asks for the runs again on its own.
    await vi.waitFor(
      async () => {
        await flush();
        expect(button("Startup")?.textContent).toBe("Startup33s");
      },
      { timeout: 5000 }
    );
    expect(startup()).not.toBeNull();
  });

  it("has no Startup and no pill for a run from before", async () => {
    await show({
      startState: "not_recorded",
      startupMs: null,
      startType: null,
      executionStartedAt: null,
    });
    await press("Steps of run #1");
    expect(button("Startup")).toBeUndefined();
    expect(button("Standard latency")).toBeUndefined();
    expect(button("Execution")).toBeDefined();
  });
});

describe("the Low latency button", () => {
  it("opens the trigger at Startup latency and saves nothing", async () => {
    await show();
    await press("Standard latency");
    await press("Turn on Low latency");
    expect(store.get(selectedNodeAtom)).toBe("trigger-1");
    expect(store.get(propertiesPanelActiveTabAtom)).toBe("properties");
    expect(store.get(focusStartupLatencyAtom)).toBe(true);
    expect(store.get(nodesAtom)[0].data).toEqual(TRIGGER.data);
  });

  it("is gone once the setting is on, for viewers and deleted workflows", async () => {
    await show();
    await press("Standard latency");
    expect(button("Turn on Low latency")).toBeDefined();
    const changes: [() => void, () => void][] = [
      [
        () => store.set(isWorkflowOwnerAtom, false),
        () => store.set(isWorkflowOwnerAtom, true),
      ],
      [
        () => store.set(workflowDeletedAtAtom, at(0)),
        () => store.set(workflowDeletedAtAtom, null),
      ],
      [
        () =>
          store.set(nodesAtom, [
            {
              ...TRIGGER,
              data: {
                ...TRIGGER.data,
                config: {
                  ...TRIGGER.data.config,
                  executionPriority: "low-latency",
                },
              },
            },
          ]),
        () => store.set(nodesAtom, [TRIGGER]),
      ],
    ];
    for (const [change, undo] of changes) {
      act(change);
      expect(button("Turn on Low latency")).toBeUndefined();
      act(undo);
      expect(button("Turn on Low latency")).toBeDefined();
    }
  });

  it("offers the plan instead, disabled for who cannot manage billing", async () => {
    lock.locked = true;
    await show();
    await press("Standard latency");
    expect(button("Turn on Low latency")).toBeUndefined();
    expect(button("Get Low latency")?.getAttribute("aria-disabled")).toBeNull();

    member.isOwner = false;
    await press("Steps of run #1");
    await press("Standard latency");
    expect(button("Get Low latency")?.getAttribute("aria-disabled")).toBe(
      "true"
    );
    await press("Get Low latency");
    expect(document.body.textContent).toContain(
      "Only organization owners can upgrade the plan."
    );
    expect(document.body.textContent).not.toContain("requires a paid plan");
  });

  it("offers it under the same name when it was on but not in the plan", async () => {
    lock.locked = true;
    await show({ lowLatencyFallbackReason: "not_entitled" });
    await press("Standard latency");
    expect(button("Get Low latency")).toBeDefined();
    expect(button("Upgrade")).toBeUndefined();
  });

  it("sits under a closed Startup too, with the benefit instead of the fact", async () => {
    await show();
    await press("Steps of run #1");
    expect(startup()).toBeNull();
    expect(offer()?.textContent).toBe("Faster startupTurn on Low latency");
    await press("Startup");
    expect(offer()?.textContent).toBe("Can be under 1sTurn on Low latency");
  });

  it.each([
    ["not_requested", "#standard-latency-and-low-latency"],
    ["none_free", "#why-no-warm-runner-was-available"],
  ])("links the docs for %s", async (reason, anchor) => {
    await show({ lowLatencyFallbackReason: reason });
    await press("Standard latency");
    expect(startup()?.querySelector("a")?.getAttribute("href")).toMatch(
      new RegExp(`${anchor}$`)
    );
  });

  it("waits inside Startup on a failed run", async () => {
    await show({ status: "error", error: "Reverted" });
    await press("Steps of run #1");
    expect(offer()).toBeNull();
    await press("Startup");
    expect(offer()).not.toBeNull();
  });

  it("is gone while an old version is previewed", async () => {
    await show();
    await press("Steps of run #1");
    expect(offer()).not.toBeNull();
    act(() => store.set(previewVersionAtom, 3));
    expect(offer()).toBeNull();
  });

  it("says nothing about the reader's plan on another organization's workflow", async () => {
    lock.locked = true;
    await show({ ...WAITING, lowLatencySetting: true }, []);
    expect(startup()?.textContent).toContain("the plan does not include it");
    expect(startup()?.textContent).toContain("Startup latencyStandard");
    expect(button("Standard latency, show startup")).toBeDefined();
    act(() => store.set(isWorkflowOwnerAtom, false));
    expect(startup()?.textContent).not.toContain("plan");
    expect(startup()?.textContent).toContain("Startup latencyLow if available");
    expect(offer()).toBeNull();
    // A read-only member of the same organization.
    act(() => store.set(isWorkflowViewerAtom, true));
    expect(startup()?.textContent).toContain("the plan does not include it");
    expect(offer()).toBeNull();
  });

  it("offers nothing while the plan is not known", async () => {
    lock.isPlanKnown = false;
    await show();
    await press("Standard latency");
    expect(startup()).not.toBeNull();
    expect(offer()).toBeNull();
  });
});
