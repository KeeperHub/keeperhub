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
import { noteServerDate } from "@/lib/server-clock";
import { transactionCheckOf } from "@/lib/workflow/checking-transactions";
import { currentWorkflowIdAtom } from "@/lib/workflow/store";

const HASH = `0x${"ab".repeat(32)}`;
const SIGNATURE =
  "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const CUT = { _truncated: true, originalSize: 1_200_000, preview: "{" };
const at = (second: number): string =>
  new Date(1_796_000_000_000 + second * 1000).toISOString();

function step(id: string, end: number | null, extra: object = {}) {
  return {
    id,
    executionId: "r1",
    nodeId: id,
    nodeName: id,
    nodeType: "web3/transfer-funds",
    status: end === null ? "running" : "success",
    input: {},
    output: end === null ? null : { success: true, transactionHash: HASH },
    error: null,
    startedAt: at(0),
    completedAt: end === null ? null : at(end),
    duration: end === null ? null : "1000",
    iterationIndex: null,
    forEachNodeId: null,
    ...extra,
  };
}

describe("transactionCheckOf", () => {
  it("starts at the last step's end once a step sent a transaction and none runs", () => {
    const startOf = (steps: ReturnType<typeof step>[]) =>
      transactionCheckOf("running", steps)?.startedAt;
    expect(startOf([step("a", 5), step("b", 3)])).toBe(Date.parse(at(5)));
    const solana = { transactionHash: SIGNATURE, chainId: 101 };
    expect(startOf([step("a", 5, { output: solana })])).toBe(Date.parse(at(5)));
    // A later step that sent nothing does not change that.
    expect(startOf([step("a", 5), step("b", 9, { output: {} })])).toBe(
      Date.parse(at(9))
    );
  });

  it.each([
    ["one", [1], 1],
    ["20 on one chain", [20], 1],
    ["21 on one chain", [21], 2],
    ["one on each of two chains", [1, 1], 2],
  ])("ends in time for %s, three minutes a round", (_, perChain, rounds) => {
    const steps = perChain.flatMap((count, chain) =>
      Array.from({ length: count }, (__, index) =>
        step(`${chain}-${index}`, 5, {
          output: { transactionHash: HASH, chainId: chain + 1 },
        })
      )
    );
    const check = transactionCheckOf("running", steps);
    expect(check?.endsBy).toBe(Date.parse(at(5)) + rounds * 180_000);
  });

  it.each([
    ["the run ended", "success", [step("a", 5)]],
    ["the run waits to start", "pending", [step("a", 5)]],
    ["a step still runs", "running", [step("a", 5), step("b", null)]],
    ["no step sent a transaction", "running", [step("a", 5, { output: {} })]],
    ["there are no steps", "running", []],
    [
      "a cut output names no transaction",
      "running",
      [step("a", 5, { output: CUT })],
    ],
    [
      "the server does not check it, as for a Solana step without its chain",
      "running",
      [step("a", 5, { output: { transactionHash: SIGNATURE } })],
    ],
    [
      "only the trigger names a transaction",
      "running",
      [step("a", 5, { nodeType: "trigger" })],
    ],
  ])("is null when %s", (_, status, steps) => {
    expect(transactionCheckOf(status, steps)).toBeNull();
  });
});

describe("the Checking transactions line of an open run", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  function answer(status: string, steps: object[]): void {
    getExecutions.mockResolvedValue({
      executions: [
        {
          id: "r1",
          workflowId: "wf-1",
          status,
          error: null,
          errorCategory: null,
          errorCode: null,
          startedAt: at(0),
          completedAt: null,
          duration: null,
          stepCount: 1,
          ranVersion: null,
        },
      ],
      nextCursor: null,
      total: 1,
    });
    getExecutionLogs.mockResolvedValue({
      execution: { id: "r1", status, transactionHashes: [] },
      logs: steps,
    });
  }

  async function wait(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  const line = (): string | undefined =>
    container.querySelector('[data-testid="checking-transactions"]')
      ?.textContent ?? undefined;

  async function open(now: number): Promise<void> {
    vi.setSystemTime(now);
    const store = createStore();
    store.set(currentWorkflowIdAtom, "wf-1");
    await act(async () => {
      root.render(
        <Provider store={store}>
          <WorkflowRuns isActive />
        </Provider>
      );
    });
  }

  it("shows after 2 seconds, starts again after a new step, and goes with the end", async () => {
    answer("running", [step("a", 5)]);
    await open(Date.parse(at(5)));
    await wait(0);
    expect(container.textContent).toContain("Run #1");
    await wait(1900);
    expect(line()).toBeUndefined();
    await wait(200);
    expect(line()).toBe("Checking transactions");

    answer("running", [step("a", 5), step("b", 8)]);
    await wait(2000);
    expect(line()).toBeUndefined();
    await wait(2100);
    expect(line()).toBe("Checking transactions");

    answer("success", [step("a", 5), step("b", 8)]);
    await wait(2100);
    expect(line()).toBeUndefined();
  });

  it("goes when the check must be over, though the run still runs", async () => {
    answer("running", [step("a", 5)]);
    await open(Date.parse(at(5)));
    await wait(178_000);
    expect(line()).toBe("Checking transactions");
    await wait(4000);
    expect(line()).toBeUndefined();
  });

  it("does not show for a run that stalled before it was opened", async () => {
    answer("running", [step("a", 5)]);
    await open(Date.parse(at(5 + 1800)));
    await wait(10_000);
    expect(container.textContent).toContain("Run #1");
    expect(line()).toBeUndefined();
  });

  it("goes in time too when the device clock is an hour behind", async () => {
    answer("running", [step("a", 5)]);
    await open(Date.parse(at(5 - 3600)));
    await wait(5000);
    expect(line()).toBe("Checking transactions");
    await wait(180_000);
    expect(line()).toBeUndefined();
  });

  it("shows when the device clock is an hour ahead of the server's", async () => {
    answer("running", [step("a", 5)]);
    vi.setSystemTime(Date.parse(at(5 + 3600)));
    noteServerDate(new Date(at(5)).toUTCString(), Date.now());
    try {
      await open(Date.now());
      await wait(4000);
      expect(line()).toBe("Checking transactions");
    } finally {
      noteServerDate(new Date().toUTCString(), Date.now());
    }
  });

  it("shows for a transaction kept beside a cut output", async () => {
    answer("running", [
      step("a", 5, { output: { ...CUT, transactionHash: HASH, chainId: 1 } }),
    ]);
    await open(Date.parse(at(5)));
    await wait(4000);
    expect(line()).toBe("Checking transactions");
  });
});
