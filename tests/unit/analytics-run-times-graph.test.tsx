// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const url = vi.hoisted(() => ({ chart: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/analytics",
  useSearchParams: () => new URLSearchParams(url.chart && `chart=${url.chart}`),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useActiveOrganization: () => ({ data: { id: "org" } }) },
}));
vi.mock("@/lib/hooks/use-org-access", () => ({
  useOrgAccess: () => ({ canEdit: true }),
}));
vi.mock("@/hooks/use-features", () => ({
  useFeatureLock: () => ({ locked: false, canOffer: false }),
}));
vi.mock("@/components/analytics/run-times-chart", () => ({
  RUN_TIMES_COLORS: { startup: "a", execution: "b" },
  RunTimesChart: () => <div data-testid="bars" />,
}));

import { AnalyticsChart } from "@/components/analytics/analytics-chart";
import type { RunTimesResponse } from "@/lib/analytics/types";
import {
  analyticsRangeAtom,
  analyticsRefreshCountAtom,
  analyticsStatusFiltersAtom,
  analyticsSummaryAtom,
} from "@/lib/atoms/analytics";

const DATA: RunTimesResponse = {
  metric: "startup",
  recordedSince: "2020-01-01T00:00:00.000Z",
  runCount: 3,
  averageMs: 12_650,
  averageStartupMs: 12_650,
  averageExecutionMs: 1950,
  previousAverageMs: 25_200,
  previousAverageStartupMs: 25_200,
  previousAverageExecutionMs: 2000,
  slowestRun: null,
  intervalMs: 3_600_000,
  buckets: [],
  slowestWorkflows: [
    {
      workflowId: "wf-1",
      workflowName: "Price check",
      runCount: 3,
      averageMs: 18_200,
      averageStartupMs: 18_200,
      averageExecutionMs: 900,
      previousAverageMs: null,
      previousAverageStartupMs: null,
      previousAverageExecutionMs: null,
      slowestRun: {
        executionId: "e1",
        workflowId: "wf-1",
        workflowName: "Price check",
        createdAt: "2026-12-21T10:00:00.000Z",
        ms: 48_000,
      },
      lowLatencyRequestedCount: 12,
      lowLatencyUsedCount: 1,
    },
  ],
  neverStartedCount: 2,
  lowLatencyRequestedCount: 12,
  lowLatencyUsedCount: 1,
};

let container: HTMLDivElement;
let root: Root;
let store: ReturnType<typeof createStore>;
let answer: () => Response;

function asked(): string[] {
  return vi
    .mocked(fetch)
    .mock.calls.map(([target]) => String(target))
    .filter((target) => target.includes("/run-times"));
}

const tree = (): ReactNode => (
  <Provider store={store}>
    <AnalyticsChart />
  </Provider>
);
const render = (): Promise<void> => act(async () => root.render(tree()));
const text = (): string => container.textContent ?? "";

function click(name: string): Promise<void> {
  const button = [...container.querySelectorAll("button")].find((entry) =>
    entry.textContent?.startsWith(name)
  );
  return act(async () => button?.click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  answer = () => Response.json(DATA);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer())
  );
  url.chart = "";
  store = createStore();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the run times graphs", () => {
  it("ask for nothing until one is selected", async () => {
    await render();
    expect(asked()).toEqual([]);
    url.chart = "startup-times";
    await render();
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toContain("metric=startup");
  });

  it("ask again for a new range and on Refresh, not for the stream or a filter", async () => {
    url.chart = "startup-times";
    await render();
    await act(async () => {
      store.set(analyticsSummaryAtom, null);
      store.set(analyticsStatusFiltersAtom, ["error"]);
    });
    expect(asked()).toHaveLength(1);
    await act(async () => store.set(analyticsRangeAtom, "7d"));
    expect(asked()).toHaveLength(2);
    expect(asked()[1]).toContain("range=7d");
    await act(async () => store.set(analyticsRefreshCountAtom, 1));
    expect(asked()).toHaveLength(3);
  });

  it("show nothing of the old range while the new one loads", async () => {
    url.chart = "startup-times";
    await render();
    expect(text()).toContain("12.6s");
    vi.mocked(fetch).mockReturnValue(new Promise(() => undefined));
    await act(async () => store.set(analyticsRangeAtom, "7d"));
    expect(text()).not.toContain("12.6s");
  });

  it("show the average, the change and the runs that never started", async () => {
    url.chart = "startup-times";
    await render();
    expect(text()).toContain("12.6s");
    expect(text()).toContain("50.00%");
    expect(text()).toContain("2never started");
  });

  it("compare the averages as they are written", async () => {
    url.chart = "startup-times";
    answer = () =>
      Response.json({
        ...DATA,
        averageStartupMs: 1049,
        previousAverageStartupMs: 1000,
      });
    await render();
    expect(text()).toContain("1.0s0%");
  });

  it.each([
    [1060, 1060, 1060, "2.0s0%"],
    // The sum of the cut parts is written with fewer digits than it has.
    [3400, 540, 510, "3.9s0%"],
    [45_600, 20_300, 19_500, "1m 05s0%"],
  ])(
    "compare a Total of %s and %s with %s as it is written",
    async (startup, execution, earlier, shown) => {
      url.chart = "total-run-times";
      answer = () =>
        Response.json({
          ...DATA,
          metric: "total",
          averageStartupMs: startup,
          averageExecutionMs: execution,
          previousAverageStartupMs: startup,
          previousAverageExecutionMs: earlier,
        });
      await render();
      expect(text()).toContain(`Average${shown}`);
    }
  );

  it.each([
    [0.0004, 500],
    [500, 0.0004],
  ])("show no change from or to under 0.001 ms", async (now, before) => {
    url.chart = "execution-times";
    answer = () =>
      Response.json({
        ...DATA,
        metric: "execution",
        averageExecutionMs: now,
        previousAverageExecutionMs: before,
      });
    await render();
    expect(text()).not.toContain("%");
  });

  it("show the change to an average under a millisecond", async () => {
    url.chart = "execution-times";
    answer = () =>
      Response.json({
        ...DATA,
        metric: "execution",
        averageExecutionMs: 0.54,
        previousAverageExecutionMs: 5,
      });
    await render();
    expect(text()).toContain("0.54ms");
    expect(text()).toContain("89.20%");
  });

  it("write the slowest run like the average, and link it above and in the list", async () => {
    url.chart = "startup-times";
    const slowestRun = { ...DATA.slowestWorkflows[0].slowestRun, ms: 48_900 };
    answer = () =>
      Response.json({
        ...DATA,
        slowestRun,
        slowestWorkflows: [{ ...DATA.slowestWorkflows[0], slowestRun }],
      });
    await render();
    await click("Slowest workflows");
    const links = [...container.querySelectorAll("a")].filter((link) =>
      link.textContent?.startsWith("48.9s")
    );
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/workflows/wf-1?tab=runs&run=e1",
      "/workflows/wf-1?tab=runs&run=e1",
    ]);
  });

  it("show the server's message and Retry", async () => {
    url.chart = "total-run-times";
    answer = () =>
      Response.json({ error: "This took too long." }, { status: 503 });
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This took too long."
    );
    answer = () => Response.json({ ...DATA, metric: "total" });
    await click("Retry");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(text()).toContain("14.5s");
  });

  it("say when nothing was recorded, with the never started runs above", async () => {
    url.chart = "startup-times";
    answer = () =>
      Response.json({
        ...DATA,
        averageMs: null,
        averageStartupMs: null,
        averageExecutionMs: null,
        slowestWorkflows: [],
      });
    await render();
    expect(text()).toContain("No startup times recorded in this range");
    expect(text()).toContain("2never started");
    expect(container.querySelector('[data-testid="bars"]')).toBeNull();
  });

  it("keep Slowest workflows closed, and close it on another choice", async () => {
    url.chart = "startup-times";
    await render();
    const rows = (): number =>
      container.querySelectorAll('[data-testid="slowest-workflow"]').length;
    expect(text()).toContain("Price check18.2s");
    expect(rows()).toBe(0);
    await click("Slowest workflows");
    expect(rows()).toBe(1);
    expect(text()).toContain("1 of 12");
    url.chart = "execution-times";
    answer = () => Response.json({ ...DATA, metric: "execution" });
    await render();
    expect(rows()).toBe(0);
    await click("Slowest workflows");
    expect(text()).not.toContain("1 of 12");
  });
});
