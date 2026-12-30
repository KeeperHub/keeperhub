// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { access, plan } = vi.hoisted(() => ({
  access: { canEdit: true },
  plan: { locked: false, isPlanKnown: true, hasBilling: true },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/hooks/use-org-access", () => ({ useOrgAccess: () => access }));
vi.mock("next/navigation", () => {
  const router = { replace: vi.fn(), push: vi.fn() };
  const params = new URLSearchParams();
  return { useRouter: () => router, useSearchParams: () => params };
});
vi.mock("@/components/analytics/project-drawer", () => ({
  ProjectDrawer: () => null,
}));
vi.mock("@/lib/auth-client", () => {
  const organization = { data: { id: "org" } };
  return { authClient: { useActiveOrganization: () => organization } };
});
vi.mock("@/hooks/use-features", () => ({
  useFeatureLock: () => plan,
}));

import { RunsTable } from "@/components/analytics/runs-table";
import { useAnalytics } from "@/components/analytics/use-analytics";
import { normalizeRunsResponse } from "@/lib/analytics/runs-response";
import type { RunsResponse, UnifiedRun } from "@/lib/analytics/types";
import {
  analyticsOpenedStepsAtom,
  analyticsRunsAtom,
  analyticsRunsErrorAtom,
  analyticsStartupFilterAtom,
} from "@/lib/atoms/analytics";
import { serverNow } from "@/lib/server-clock";

const AT = Date.now() - 60_000;
const at = (ms: number): string => new Date(AT + ms).toISOString();

function run(id: string, extra: Partial<UnifiedRun> = {}): UnifiedRun {
  return {
    id,
    source: "workflow",
    status: "success",
    startedAt: at(0),
    completedAt: at(31_900),
    durationMs: 900,
    workflowId: "wf-a",
    workflowName: id,
    directType: null,
    network: null,
    networks: [],
    gasNetworks: [],
    gasCostWei: null,
    transactionHashes: [],
    gasUsedWei: null,
    totalSteps: 1,
    completedSteps: 1,
    error: null,
    errorCode: null,
    errorType: null,
    errorCategory: null,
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
    ...extra,
  } as UnifiedRun;
}

const PENDING: Partial<UnifiedRun> = {
  status: "running",
  startState: "waiting",
  completedAt: null,
  durationMs: null,
  executionStartedAt: null,
  startupMs: null,
  runnerStartMs: null,
  executionMs: null,
  startType: null,
  lowLatencyFallbackReason: null,
};

function page(runs: UnifiedRun[], extra: Partial<RunsResponse> = {}) {
  return {
    runs,
    nextCursor: null,
    total: 312,
    page: 1,
    pageSize: 50,
    ...extra,
  };
}

let container: HTMLDivElement;
let root: Root;
let store: ReturnType<typeof createStore>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json([]))
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  store = createStore();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function asked(part: string): string[] {
  return vi
    .mocked(fetch)
    .mock.calls.map(([target]) => String(target))
    .filter((target) => target.includes(part));
}

function show(): Promise<void> {
  return act(async () =>
    root.render(
      <Provider store={store}>
        <RunsTable />
      </Provider>
    )
  );
}

function cell(name: string, column: "startup" | "execution"): string {
  const row = [...container.querySelectorAll("tbody tr")].find((entry) =>
    entry.textContent?.startsWith(name)
  );
  return (
    row?.querySelector(`[data-testid="analytics-run-${column}"]`)
      ?.textContent ?? "missing"
  );
}

describe("the Startup and Execution columns", () => {
  it("write each kind of run", async () => {
    store.set(
      analyticsRunsAtom,
      page([
        run("started"),
        run("low", { startType: "low-latency", startupMs: 2300 }),
        run("pending", PENDING),
        run("never", {
          ...PENDING,
          status: "system_error",
          startState: "never_started",
          startupMs: 340_000,
          completedAt: at(338_000),
        }),
        run("hand", {
          trigger: "manual",
          sourceAt: null,
          triggerDelayMs: null,
          startType: "in-process",
          startupMs: 300,
        }),
        run("before", {
          startState: undefined,
          executionMs: undefined,
          durationMs: 4200,
        }),
        run("event", {
          trigger: "event",
          sourceAt: null,
          triggerDelayMs: null,
          startupMs: null,
        }),
        run("old", {
          startState: "not_recorded",
          startupMs: null,
          startType: null,
        }),
      ])
    );
    await show();
    expect(cell("started", "startup")).toBe("Standard latency33s");
    expect(cell("started", "execution")).toBe("900ms");
    expect(cell("low", "startup")).toBe("Low latency2.3s");
    expect(cell("pending", "startup")).toMatch(/^Standard latency1m 0\ds/);
    expect(cell("pending", "execution")).toBe("-");
    expect(cell("never", "startup")).toContain("5m 40s");
    expect(cell("never", "execution")).toBe("-");
    expect(cell("hand", "startup")).toBe("300ms");
    expect(cell("before", "execution")).toBe("4.2s");
    // Its trigger time is not known, but its latency is.
    expect(cell("event", "startup")).toBe("Standard latency-");
    expect(cell("old", "startup")).toBe("-");
    expect(container.textContent).toContain("Pending");
  });

  it("opens a row from its latency icon only as a tooltip", async () => {
    store.set(analyticsRunsAtom, page([run("started")]));
    await show();
    await act(async () =>
      container
        .querySelector<HTMLElement>(
          '[data-testid="analytics-run-startup"] button'
        )
        ?.click()
    );
    expect(asked("/steps")).toEqual([]);
  });

  it("offers a viewer nothing to turn on", async () => {
    access.canEdit = false;
    store.set(analyticsRunsAtom, page([run("pending", PENDING)]));
    await show();
    await act(async () =>
      container.querySelector<HTMLElement>("tbody tr")?.click()
    );
    access.canEdit = true;
    expect(container.textContent).toContain("Runner start");
    expect(container.textContent).not.toContain("Turn on Low latency");
    expect(container.textContent).not.toContain("Can be under 1s");
  });

  it("links Turn on Low latency to the run in a new tab, unless it is deleted", async () => {
    store.set(
      analyticsRunsAtom,
      page([
        run("pending", PENDING),
        run("gone", { ...PENDING, workflowDeleted: true }),
      ])
    );
    await show();
    for (const row of [
      ...container.querySelectorAll<HTMLElement>("tbody tr"),
    ]) {
      await act(async () => row.click());
    }
    const links = [...container.querySelectorAll("a")].filter((link) =>
      link.textContent?.startsWith("Turn on Low latency")
    );
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe(
      "/workflows/wf-a?tab=runs&run=pending"
    );
    expect(links[0].target).toBe("_blank");
  });
});

describe("the Low latency offer of an opened row", () => {
  const open = async (extra: Partial<UnifiedRun>): Promise<string> => {
    store.set(analyticsRunsAtom, page([run("a", extra)]));
    await show();
    await act(async () =>
      container.querySelector<HTMLElement>("tbody tr")?.click()
    );
    return (
      container.querySelector('[data-testid="startup-offer"]')?.textContent ??
      "none"
    );
  };

  it("shows under a closed Startup after a slow Runner start", async () => {
    expect(await open({})).toContain("Faster startup");
  });

  it.each([
    ["a quick Runner start", { runnerStartMs: 4900 }],
    [
      "Low latency",
      { startType: "low-latency", lowLatencyFallbackReason: null },
    ],
    ["no warm runner free", { lowLatencyFallbackReason: "none_free" }],
  ] as [string, Partial<UnifiedRun>][])(
    "is not there after %s",
    async (_name, extra) => {
      expect(await open(extra)).toBe("none");
    }
  );
});

const step = (
  id: string,
  from: number,
  to: number,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  id,
  nodeId: id,
  nodeName: id,
  nodeType: "action",
  status: "success",
  startedAt: at(from),
  completedAt: at(to),
  durationMs: to - from,
  error: null,
  iterationIndex: null,
  forEachNodeId: null,
  canRunAtOnce: false,
  network: null,
  gasCostWei: null,
  sponsored: false,
  rpcOrigin: null,
  rpcConfigId: null,
  rpcConfigName: null,
  rpcFailedOver: false,
  rpcEndpoints: [],
  ...extra,
});
const openWith = async (steps: Record<string, unknown>[]): Promise<void> => {
  vi.mocked(fetch).mockImplementation(async () => Response.json(steps));
  store.set(analyticsRunsAtom, page([run("a")]));
  await show();
  await act(async () =>
    container.querySelector<HTMLElement>("tbody tr")?.click()
  );
};
const iterations = (): (string | null)[] =>
  [...container.querySelectorAll("button")]
    .map((button) => button.textContent)
    .filter((text) => text?.startsWith("Iteration"));

const loop = { nodeType: "For Each" };
const inside = (parent: string, iterationIndex: number) => ({
  forEachNodeId: parent,
  iterationIndex,
});

describe("the lengths of a loop in an opened row", () => {
  it("count steps that ran at the same time once", async () => {
    await openWith([
      step("loop", 0, 0, loop),
      step("read", 100, 1100, inside("loop", 0)),
      step("write", 200, 2100, inside("loop", 0)),
      step("again", 2100, 2100, inside("loop", 1)),
    ]);
    expect(iterations()).toEqual(["Iteration 12s", "Iteration 2<1ms"]);
    // The loop's own step took no time; the row has its iterations' 2 seconds.
    expect(
      container.querySelector('[data-testid="analytics-step"]')?.textContent
    ).toContain("2s");
  });

  it("are left out where a step may be under the wrong iteration", async () => {
    await openWith([
      step("loop", 0, 0, { ...loop, canRunAtOnce: true }),
      step("inner", 100, 100, { ...loop, ...inside("loop", 0) }),
      step("inner", 2000, 2000, {
        ...loop,
        ...inside("loop", 1),
        id: "inner2",
      }),
    ]);
    expect(iterations()).toEqual(["Iteration 1", "Iteration 2"]);
  });
});

describe("a loop inside a loop in an opened row", () => {
  const click = (name: string): Promise<void> =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.startsWith(name))
        ?.click()
    );
  const loopText = (index: number): string | null | undefined =>
    container.querySelectorAll('[data-testid="analytics-step"]')[index]
      ?.textContent;
  const nested = (
    outerCount: number,
    status = "success",
    canRunAtOnce = false
  ) => [
    step("loop", 0, 0, { ...loop, canRunAtOnce }),
    ...Array.from({ length: outerCount }, (_, index) => [
      step("inner", 100 + index * 2000, 100 + index * 2000, {
        ...loop,
        ...inside("loop", index),
        id: `inner${index}`,
      }),
      step("read", 200 + index * 2000, 1400 + index * 2000, {
        ...inside("inner", 0),
        id: `read${index}`,
        status,
      }),
    ]).flat(),
  ];

  it("has its lengths when only one iteration has a loop", async () => {
    await openWith(nested(1));
    await click("Iteration 1");
    expect(iterations()).toEqual(["Iteration 11.3s", "Iteration 11.2s"]);
  });

  it("has no lengths further in when the steps may be mixed up", async () => {
    await openWith(nested(2, "success", true));
    await click("Iteration 1");
    expect(iterations()).toEqual(["Iteration 1", "Iteration 1", "Iteration 2"]);
    // The loop inside: its name and start time, then its first iteration.
    expect(loopText(1)).toMatch(/\d{2}:\d{2}:\d{2}( [AP]M)?Iteration 1/);
  });

  it("has its lengths when the iterations ran one after the other", async () => {
    await openWith(nested(2));
    await click("Iteration 1");
    expect(iterations()).toEqual([
      "Iteration 11.3s",
      "Iteration 11.2s",
      "Iteration 21.3s",
    ]);
  });

  it("marks the closed loop and iteration when a step inside failed", async () => {
    await openWith(nested(1, "error"));
    expect(loopText(0)).toContain("Failed");
    expect(loopText(0)).toContain("Iteration 1failed");
  });
});

describe("the name of a step in an opened row", () => {
  it("is without its type, which is there only for a step without a name", async () => {
    await openWith([
      step("a", 0, 1000, { nodeName: "Read price", nodeType: "web3/read" }),
      step("b", 1000, 2000, { nodeName: "", nodeType: "web3/write" }),
    ]);
    const texts = [
      ...container.querySelectorAll('[data-testid="analytics-step"]'),
    ].map((entry) => entry.textContent);
    expect(texts[0]).toContain("Read price");
    expect(texts[0]).not.toContain("web3/read");
    expect(texts[1]).toContain("web3/write");
  });
});

describe("the text of an opened row", () => {
  const text = (): string => container.textContent ?? "";
  const failedRun = { status: "error", error: "Step failed" } as const;
  const openRow = async (
    extra: Partial<UnifiedRun>,
    answer: () => Response
  ): Promise<void> => {
    vi.mocked(fetch).mockImplementation(async () => answer());
    store.set(analyticsRunsAtom, page([run("a", extra)]));
    await show();
    await act(async () =>
      container.querySelector<HTMLElement>("tbody tr")?.click()
    );
  };
  const message = (): Element | null =>
    container.querySelector('[data-testid="run-error"]');

  it("has the run's message only without steps", async () => {
    await openRow(failedRun, () => Response.json([]));
    expect(message()).not.toBeNull();
    expect(text()).toContain("No step logs available");
  });

  it("leaves the message to the failed step", async () => {
    await openRow(failedRun, () => Response.json([step("read", 0, 100)]));
    expect(message()).toBeNull();
  });

  it("says nothing about steps for a run that never started", async () => {
    await openRow(
      { ...PENDING, status: "system_error", startState: "never_started" },
      () => Response.json([])
    );
    expect(text()).not.toContain("No step logs available");
  });

  it.each([
    ["an error", () => new Response(null, { status: 500 })],
    [
      "a lost connection",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])(
    "says when the steps could not be loaded after %s",
    async (_name, answer) => {
      await openRow({}, answer);
      expect(text()).toContain("Could not load the steps.");
      expect(text()).not.toContain("No step logs available");
      // Nothing is left for the timer: the run has ended.
      expect(store.get(analyticsOpenedStepsAtom).a.final).toBe(true);
    }
  );
});

describe("the steps of an opened row", () => {
  const click = (): Promise<void> =>
    act(async () => container.querySelector<HTMLElement>("tbody tr")?.click());
  const kept = (): string[] => Object.keys(store.get(analyticsOpenedStepsAtom));

  it("are not kept when the row closed before they came", async () => {
    store.set(analyticsRunsAtom, page([run("a")]));
    await show();
    let answer: (response: Response) => void = () => undefined;
    vi.mocked(fetch).mockReturnValue(
      new Promise<Response>((resolve) => {
        answer = resolve;
      })
    );
    await click();
    await click();
    await act(async () => answer(Response.json([])));
    expect(kept()).toEqual([]);
  });

  it("go when the row leaves the list", async () => {
    store.set(analyticsRunsAtom, page([run("a")]));
    await show();
    await click();
    expect(kept()).toEqual(["a"]);
    await act(async () => store.set(analyticsRunsAtom, page([run("b")])));
    expect(kept()).toEqual([]);
  });
});

describe("the end of the list with a Startup filter", () => {
  const NOTE = "Showing the newest 2,000 runs.";
  const next = (): HTMLButtonElement | undefined =>
    [...container.querySelectorAll("button")].find((button) =>
      /next/i.test(button.getAttribute("aria-label") ?? "")
    );

  it.each([
    [40, 5210, true, true],
    [39, 5210, true, false],
    [40, 2000, true, false],
    [40, 5210, false, false],
  ])(
    "page %i of %i runs, filter %s: note %s",
    async (number, total, filtered, noted) => {
      store.set(analyticsStartupFilterAtom, filtered ? "over5s" : null);
      store.set(analyticsRunsAtom, page([run("a")], { page: number, total }));
      await show();
      expect(container.textContent?.includes(NOTE)).toBe(noted);
      expect(container.textContent).toContain(total.toLocaleString("en-US"));
      if (noted) {
        expect(next()?.disabled).toBe(true);
      }
    }
  );
});

describe("a list that took too long", () => {
  it("shows the message with Retry, which asks for the same page", async () => {
    store.set(analyticsRunsAtom, page([run("a")]));
    store.set(analyticsRunsErrorAtom, {
      message: "This took too long.",
      page: 3,
    });
    await show();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This took too long."
    );
    // The arrows belong to the page that was asked for.
    expect(container.textContent).toContain("101\u2013150 of 312");
    vi.mocked(fetch).mockClear();
    await act(async () =>
      container
        .querySelector<HTMLElement>('[aria-label="Previous page"]')
        ?.click()
    );
    expect(asked("/runs?")[0]).toContain("page=2");
    store.set(analyticsRunsErrorAtom, {
      message: "This took too long.",
      page: 3,
    });
    await act(async () => undefined);
    vi.mocked(fetch).mockClear();
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json(page([run("b")], { page: 3 }))
    );
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Retry")
        ?.click()
    );
    expect(asked("/runs?")[0]).toContain("page=3");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("a new filter after a list that took too long", () => {
  it("starts at the first page, which Refresh asks for again", async () => {
    store.set(analyticsRunsErrorAtom, { message: "Too long", page: 3 });
    await show();
    await act(async () => store.set(analyticsStartupFilterAtom, "over1s"));
    expect(store.get(analyticsRunsErrorAtom)?.page).toBe(1);
    expect(container.textContent).toContain(
      "The runs took too long to load. Click the refresh button at the top"
    );
    expect(container.textContent).not.toContain("Retry");
  });
});

describe("a reload without the total", () => {
  it("keeps the one it had", () => {
    const answer = { ...page([run("a")]), total: null };
    expect(normalizeRunsResponse(answer, 312).total).toBe(312);
  });
});

/** What the other requests of the page answer, all in one. */
const EVERYTHING_ELSE = {
  totalRuns: 1,
  totalGasWei: "0",
  successRate: 1,
  avgDurationMs: null,
  buckets: [],
  summary: {},
  ownRpcOnlyChains: [],
  statusCounts: {},
};

describe("rows that are not finished", () => {
  let streams: { onerror?: () => void }[];
  let rows: UnifiedRun[];

  function Page(): null {
    useAnalytics(["runs"]);
    return null;
  }

  const calls = (): string[] => asked("/api/analytics/");

  async function start(): Promise<void> {
    vi.useFakeTimers();
    streams = [];
    vi.stubGlobal(
      "EventSource",
      class {
        onerror?: () => void;
        constructor() {
          streams.push(this);
        }
        close = vi.fn();
      }
    );
    vi.mocked(fetch).mockImplementation(async (target) => {
      if (!String(target).includes("/runs?")) {
        return Response.json(EVERYTHING_ELSE);
      }
      const total = String(target).includes("total=false") ? null : 312;
      return Response.json({ ...page(rows), total });
    });
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Page />
        </Provider>
      )
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    vi.mocked(fetch).mockClear();
  }
  const wait = (): Promise<unknown> =>
    act(() => vi.advanceTimersByTimeAsync(10_000));

  it("reload alone while the stream works, and stop when all have ended", async () => {
    rows = [run("a", PENDING)];
    await start();
    rows = [run("a")];
    await wait();
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).toContain("total=false");
    expect(store.get(analyticsRunsAtom)?.total).toBe(312);
    expect(store.get(analyticsRunsAtom)?.runs[0].status).toBe("success");
    await wait();
    expect(calls()).toHaveLength(1);
  });

  it.each([
    ["the rows alone", false, 1],
    ["everything", true, 5],
  ])(
    "measure the server's clock from when %s was asked",
    async (_name, streamFailed, count) => {
      rows = [run("a", PENDING)];
      await start();
      if (streamFailed) {
        act(() => streams.at(-1)?.onerror?.());
      }
      // The first answer takes 40 seconds and has the time it was written at.
      const date = new Date(Date.now() + 10_000).toUTCString();
      vi.mocked(fetch).mockImplementation(async (target) => {
        await new Promise((resolve) => {
          setTimeout(resolve, 40_000);
        });
        const body = String(target).includes("/runs?")
          ? page([run("a")])
          : EVERYTHING_ELSE;
        return Response.json(body, { headers: { date } });
      });
      await act(() => vi.advanceTimersByTimeAsync(50_000));
      expect(calls()).toHaveLength(count);
      expect(serverNow()).toBe(Date.now());
    }
  );

  it("ask again for steps past a request that fails, without a longer pause", async () => {
    rows = [run("a"), run("b")];
    await start();
    store.set(analyticsOpenedStepsAtom, {
      a: { steps: null, final: false },
      b: { steps: null, final: false },
    });
    const answerRows = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (target, init) => {
      if (String(target).includes("/runs/a/steps")) {
        throw new TypeError("Failed to fetch");
      }
      return String(target).includes("/runs/b/steps")
        ? Response.json([])
        : ((await answerRows?.(target, init)) as Response);
    });
    await wait();
    expect(store.get(analyticsOpenedStepsAtom)).toEqual({
      a: { steps: null, final: false },
      b: { steps: [], final: true },
    });
    await wait();
    expect(asked("/runs/a/steps")).toHaveLength(2);
  });

  it("leave with their total when a full reload took too long", async () => {
    rows = [run("a")];
    await start();
    vi.mocked(fetch).mockImplementation(async (target) =>
      String(target).includes("/runs?")
        ? Response.json({ error: "This took too long." }, { status: 503 })
        : Response.json(EVERYTHING_ELSE)
    );
    await act(async () => {
      store.set(analyticsStartupFilterAtom, "over1s");
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(store.get(analyticsRunsAtom)).toBeNull();
    expect(store.get(analyticsRunsErrorAtom)).toEqual({
      message: "This took too long.",
      page: 1,
    });
  });

  it("ask for the page that took too long, not for the first", async () => {
    rows = [run("a")];
    await start();
    act(() => streams.at(-1)?.onerror?.());
    store.set(analyticsRunsAtom, null);
    store.set(analyticsRunsErrorAtom, { message: "Too long", page: 3 });
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 500 }));
    await wait();
    expect(asked("/runs?")[0]).toContain("page=3");
    // A failure without a message does not forget the page.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(asked("/runs?").length).toBeGreaterThan(1);
    expect(asked("/runs?").at(-1)).toContain("page=3");
  });

  it("ask nothing more once the page has closed", async () => {
    rows = [run("a", PENDING)];
    await start();
    act(() => root.unmount());
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(calls()).toEqual([]);
  });

  it("ask nothing when every run has ended", async () => {
    rows = [run("a")];
    await start();
    await wait();
    expect(calls()).toEqual([]);
  });

  it("come with everything else after the stream failed", async () => {
    rows = [run("a")];
    await start();
    act(() => streams.at(-1)?.onerror?.());
    await wait();
    expect(calls()).toHaveLength(5);
    expect(calls().join()).not.toContain("total=false");
  });
});
