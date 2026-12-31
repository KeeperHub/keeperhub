// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { auth, nav, toastError, orgLoadFailed } = vi.hoisted(() => ({
  auth: {
    session: { data: { user: { id: "u", isAnonymous: false } } } as {
      data: unknown;
    },
    organization: { data: { id: "org" } } as {
      data: { id: string } | null;
      isPending?: boolean;
    },
  },
  nav: { chart: "" },
  toastError: vi.fn(),
  orgLoadFailed: { current: false },
}));
vi.mock("server-only", () => ({}));
vi.mock("sonner", () => ({ toast: { error: toastError } }));
vi.mock("next/navigation", () => {
  const router = { replace: vi.fn(), push: vi.fn() };
  const params = new Map<string, URLSearchParams>();
  return {
    useRouter: () => router,
    useSearchParams: () => {
      const known = params.get(nav.chart);
      const value =
        known ?? new URLSearchParams(nav.chart ? { chart: nav.chart } : {});
      params.set(nav.chart, value);
      return value;
    },
  };
});
vi.mock("@/lib/auth-client", () => ({
  authClient: { useActiveOrganization: () => auth.organization },
  useSession: () => auth.session,
}));
vi.mock("@/lib/hooks/use-org-access", () => ({
  useOrgAccess: () => ({ canEdit: true, isViewer: false }),
}));
vi.mock("@/lib/hooks/use-organization", () => ({
  useActiveMember: () => ({ isOwner: true }),
  activeOrgLoadFailed: () => orgLoadFailed.current,
}));
vi.mock("@/hooks/use-features", () => ({
  useFeatureLock: () => ({ locked: false, hasBilling: true }),
}));
vi.mock("@/components/analytics/project-drawer", () => ({
  ProjectDrawer: () => null,
}));

import { AnalyticsPage } from "@/components/analytics/analytics-page";
import {
  analyticsNetworkFiltersAtom,
  analyticsPageLoadingAtom,
  analyticsProjectIdAtom,
  analyticsRangeAtom,
  analyticsRunsAtom,
} from "@/lib/atoms/analytics";

const LIMIT_MS = 45_000;

type Endpoint = "summary" | "time-series" | "rpc-usage" | "runs" | "facets";
type Answer = () => Response | Promise<Response>;

/** Each period has its own number of runs, so an old one is recognized. */
const RUNS: Record<string, number> = {
  "1h": 101,
  "24h": 124,
  "7d": 107,
  "30d": 130,
};
const rangeOf = (url: string): string =>
  new URL(url, "http://localhost").searchParams.get("range") ?? "";

function body(endpoint: Endpoint, url: string): unknown {
  const count = RUNS[rangeOf(url)];
  const id = `run-${rangeOf(url)}`;
  switch (endpoint) {
    case "summary":
      return {
        totalRuns: count,
        successCount: count,
        errorCount: 0,
        cancelledCount: 0,
        skippedCount: 0,
        notLandedCount: 0,
        successRate: 1,
        avgDurationMs: 900,
        totalGasWei: "0",
        sponsoredGasWei: "0",
        activeRuns: 0,
        previousPeriod: null,
      };
    case "time-series":
      return { buckets: [], intervalMs: 3_600_000 };
    case "rpc-usage":
      return {
        summary: {
          requests: count,
          ownRequests: 0,
          platformRequests: count,
          errors: 0,
          timeouts: 0,
          rateLimited: 0,
          reverts: 0,
          failovers: 0,
          avgLatencyMs: 10,
          maxLatencyMs: 20,
          wsConnects: 0,
          eventsReceived: 0,
        },
        ownRpcOnlyChains: [],
        buckets: [],
        intervalMs: 3_600_000,
        breakdown: [],
      };
    case "runs":
      return {
        runs: [
          {
            id,
            source: "direct",
            status: "success",
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: 900,
            workflowId: null,
            workflowName: null,
            directType: id,
            transactionHashes: [],
          },
        ],
        nextCursor: null,
        total: count,
        page: Number(
          new URL(url, "http://localhost").searchParams.get("page") ?? 1
        ),
        pageSize: 50,
      };
    default:
      return { statusCounts: { success: count }, networkCounts: {} };
  }
}

let container: HTMLDivElement;
let root: Root;
let store: ReturnType<typeof createStore>;
let answers: Partial<Record<Endpoint, Answer>>;
let delays: Partial<Record<Endpoint, number>>;
let streams: {
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
}[];

const endpointOf = (url: string): Endpoint =>
  new URL(url, "http://localhost").pathname.split("/").at(-1) as Endpoint;

function never(): Promise<Response> {
  return new Promise(() => undefined);
}

/** Answers like the server, also after a delay, and stops when it is aborted. */
function serve(target: unknown, init?: RequestInit): Promise<Response> {
  const url = String(target);
  if (!url.startsWith("/api/analytics/")) {
    return Promise.resolve(Response.json([]));
  }
  const endpoint = endpointOf(url);
  const answer =
    answers[endpoint] ?? (() => Response.json(body(endpoint, url)));
  return new Promise((resolve, reject) => {
    const stop = (): void =>
      reject(new DOMException("The request was aborted.", "AbortError"));
    if (init?.signal?.aborted) {
      stop();
    }
    init?.signal?.addEventListener("abort", stop);
    const reply = (): void => {
      Promise.resolve().then(answer).then(resolve, reject);
    };
    const delay = delays[endpoint];
    if (delay) {
      setTimeout(reply, delay);
    } else {
      reply();
    }
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(serve));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  streams = [];
  vi.stubGlobal(
    "EventSource",
    class {
      onmessage = undefined;
      onerror = undefined;
      constructor() {
        streams.push(this);
      }
      close = vi.fn();
    }
  );
  answers = {};
  delays = {};
  nav.chart = "";
  auth.organization = { data: { id: "org" } };
  toastError.mockClear();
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

const wait = (ms: number): Promise<unknown> =>
  act(() => vi.advanceTimersByTimeAsync(ms));

async function open(): Promise<void> {
  await act(async () =>
    root.render(
      <Provider store={store}>
        <AnalyticsPage />
      </Provider>
    )
  );
  await wait(0);
}

async function choose(range: "1h" | "24h" | "7d" | "30d"): Promise<void> {
  await act(async () => store.set(analyticsRangeAtom, range));
}

const PART_IDS = {
  cards: "kpi-cards",
  chart: "time-series-chart",
  rpc: "rpc-usage-chart",
  runs: "runs-table",
};
const element = (testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`);
const stateOf = (part: keyof typeof PART_IDS): string | undefined => {
  const box = element(PART_IDS[part]);
  // The two signals never contradict each other.
  expect(box?.dataset.ready).toBe(String(box?.dataset.state === "loaded"));
  return box?.dataset.state;
};
const states = (): (string | undefined)[] => [
  stateOf("cards"),
  stateOf("chart"),
  stateOf("runs"),
];
const text = (): string => container.textContent ?? "";
const beside = (): string => element("analytics-updated")?.textContent ?? "";
const PARTS = ["kpi-cards", "time-series-chart", "runs-table"];
const partsText = (): string =>
  PARTS.map((part) => element(part)?.textContent).join(" ");
/** The moving grey blocks in the cards, the chart and the list. */
const blocks = (): (number | undefined)[] =>
  PARTS.map((part) => element(part)?.querySelectorAll(".animate-pulse").length);
const colorBeside = (): string | undefined =>
  element("analytics-updated")?.className.match(
    /(?<= )text-(red|yellow|foreground)/
  )?.[1];
const isTurning = (): boolean =>
  refreshButton().querySelector(".animate-spin") !== null;
const spoken = (): string => element("analytics-status")?.textContent ?? "";
const refreshButton = (): HTMLElement =>
  container.querySelector('[aria-label="Refresh data"]') as HTMLElement;
const asked = (endpoint: Endpoint): string[] =>
  vi
    .mocked(fetch)
    .mock.calls.map(([target]) => String(target))
    .filter(
      (url) => url.startsWith("/api/analytics/") && endpointOf(url) === endpoint
    );
const event = (type: string, data: unknown = {}): Promise<void> =>
  act(async () =>
    streams.at(-1)?.onmessage?.({ data: JSON.stringify({ type, data }) })
  );

const next = (): Promise<void> =>
  act(async () =>
    container.querySelector<HTMLElement>('[aria-label="Next page"]')?.click()
  );

const EVERY: Endpoint[] = [
  "summary",
  "time-series",
  "rpc-usage",
  "runs",
  "facets",
];
const all = (answer: Answer): void => {
  answers = Object.fromEntries(EVERY.map((endpoint) => [endpoint, answer]));
};
const slowly = (ms: number): void => {
  delays = Object.fromEntries(EVERY.map((endpoint) => [endpoint, ms]));
};

describe("a new period", () => {
  it("shows nothing of the old one while it loads, only moving grey blocks", async () => {
    await open();
    expect(states()).toEqual(["loaded", "loaded", "loaded"]);
    expect(text()).toContain("124");
    expect(text()).toContain("run-24h");

    slowly(20_000);
    await choose("30d");
    expect(states()).toEqual(["loading", "loading", "loading"]);
    expect(text()).not.toMatch(/124|run-24h|Updated/);
    expect(blocks()).toEqual([4, 1, 5]);

    // The icon shows the wait, after a second. No text does.
    await wait(999);
    expect(isTurning()).toBe(false);
    await wait(1);
    expect(isTurning()).toBe(true);
    await wait(4000);
    expect(isTurning()).toBe(true);
    expect(beside()).toBe("");
    expect(partsText()).not.toMatch(/loading|longer/i);
    expect(blocks()).toEqual([4, 1, 5]);
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(1);
    await wait(15_000);
    expect(isTurning()).toBe(false);
    expect(states()).toEqual(["loaded", "loaded", "loaded"]);
    expect(text()).toContain("130");
    expect(text()).toContain("run-30d");
    expect(beside()).toBe("Updated just now");
    expect(colorBeside()).toBe("foreground");
  });

  it("turns the refresh icon at once for the reader's own refresh", async () => {
    await open();
    slowly(2000);
    await act(async () => refreshButton().click());
    expect(isTurning()).toBe(true);
    await wait(2000);
    expect(isTurning()).toBe(false);
  });

  it("shows each part when it is ready", async () => {
    await open();
    delays = { "time-series": 8000 };
    await choose("30d");
    await wait(5000);
    expect(states()).toEqual(["loaded", "loading", "loaded"]);
    expect(beside()).toBe("");
    expect(isTurning()).toBe(true);
  });

  it("ends with the last choice, however late the others answer", async () => {
    await open();
    slowly(3000);
    await choose("7d");
    await wait(1000);
    await choose("30d");
    await wait(1000);
    await choose("24h");
    await wait(10_000);
    expect(text()).toContain("run-24h");
    expect(text()).not.toMatch(/run-7d|run-30d|107|130/);
  });

  it("is the same for a project, except for the RPC chart", async () => {
    nav.chart = "rpc";
    await open();
    slowly(3000);
    await act(async () => store.set(analyticsProjectIdAtom, "p"));
    expect(stateOf("cards")).toBe("loading");
    expect(stateOf("runs")).toBe("loading");
    expect(stateOf("rpc")).toBe("loaded");
    expect(asked("rpc-usage").join()).not.toContain("projectId");
  });

  it("is the same for an organization", async () => {
    await open();
    slowly(3000);
    auth.organization = { data: { id: "other" } };
    await open();
    expect(states()).toEqual(["loading", "loading", "loading"]);
    expect(text()).not.toMatch(/124|run-24h/);
  });
});

describe("a part that fails", () => {
  it("says so in its place, and Refresh loads it again", async () => {
    await open();
    answers = { "time-series": () => new Response(null, { status: 500 }) };
    await choose("30d");
    await wait(0);
    expect(states()).toEqual(["loaded", "failed", "loaded"]);
    expect(element("executions-failed")?.textContent).toBe(
      "The chart could not be loaded. Click the refresh button at the top to try again."
    );
    expect(beside()).toBe("Not all loaded");
    expect(colorBeside()).toBe("red");
    expect(toastError).not.toHaveBeenCalled();

    answers = {};
    slowly(500);
    await act(async () => refreshButton().click());
    expect(states()).toEqual(["loaded", "loading", "loaded"]);
    await wait(500);
    expect(states()).toEqual(["loaded", "loaded", "loaded"]);
  });

  it.each([
    ["400", () => new Response(null, { status: 400 })],
    ["404", () => new Response(null, { status: 404 })],
    ["429", () => new Response(null, { status: 429 })],
    ["500", () => new Response(null, { status: 500 })],
    ["502", () => new Response("<html>", { status: 502 })],
    ["503", () => new Response(null, { status: 503 })],
    ["504", () => new Response(null, { status: 504 })],
    ["an empty answer", () => new Response("")],
    ["a page instead of data", () => new Response("<html></html>")],
    ["null", () => Response.json(null)],
    ["an answer without the fields", () => Response.json({})],
    [
      "an answer with only some fields",
      () => Response.json({ totalRuns: 5, totalGasWei: "0" }),
    ],
  ] as [string, Answer][])(
    "after %s never says that there were no runs",
    async (_name, answer) => {
      all(answer);
      await open();
      expect(states()).toEqual(["failed", "failed", "failed"]);
      expect(beside()).toBe("Not loaded");
      expect(colorBeside()).toBe("red");
      expect(
        text().match(/Not loadedClick refresh at the top\./g)
      ).toHaveLength(4);
      expect(text()).not.toMatch(/No (runs|exec|RPC)|\d{3}|fetch/);
    }
  );

  it("asks to reload the page when the server refuses", async () => {
    all(() => new Response(null, { status: 403 }));
    await open();
    expect(element("runs-failed")?.textContent).toBe(
      "The runs could not be loaded. Reload the page to see your data."
    );
    expect(text()).toContain("Not loadedReload the page.");
  });

  it("asks to check the connection when nothing answers", async () => {
    all(() => Promise.reject(new TypeError("Failed to fetch")));
    await open();
    expect(element("executions-failed")?.textContent).toBe(
      "The chart could not be loaded. Check your internet connection, then click the refresh button at the top."
    );
  });

  it.each([
    ["30d", ", or choose a shorter period."],
    ["1h", " to try again."],
  ] as const)(
    "gives up after the limit, in %s with the end '%s'",
    async (range, end) => {
      await open();
      all(never);
      await choose(range);
      await wait(LIMIT_MS - 1);
      expect(states()).toEqual(["loading", "loading", "loading"]);
      await wait(1);
      expect(states()).toEqual(["failed", "failed", "failed"]);
      expect(element("executions-failed")?.textContent).toBe(
        `The chart took too long to load. Click the refresh button at the top${end}`
      );
      expect(beside()).toBe("Not loaded");
      expect(colorBeside()).toBe("yellow");
    }
  );

  it("is red when another part failed for another reason", async () => {
    await open();
    answers = {
      "time-series": never,
      runs: () => new Response(null, { status: 500 }),
    };
    await choose("30d");
    await wait(LIMIT_MS);
    expect(states()).toEqual(["loaded", "failed", "failed"]);
    expect(beside()).toBe("Not all loaded");
    expect(colorBeside()).toBe("red");
  });

  it("also gives up on an answer that starts and then stops", async () => {
    await open();
    answers = {
      "time-series": () => {
        const signal = vi
          .mocked(fetch)
          .mock.calls.findLast(([target]) =>
            String(target).includes("time-series")
          )?.[1]?.signal;
        return new Response(
          new ReadableStream({
            start(controller): void {
              controller.enqueue(new TextEncoder().encode('{"buckets":'));
              signal?.addEventListener("abort", () =>
                controller.error(new DOMException("Aborted", "AbortError"))
              );
            },
          })
        );
      },
    };
    await choose("30d");
    await wait(LIMIT_MS);
    expect(stateOf("chart")).toBe("failed");
    expect(text()).toContain("The chart took too long to load.");
  });

  it("suggests a shorter period after a slow failure", async () => {
    await open();
    answers = { runs: () => new Response(null, { status: 500 }) };
    delays = { runs: 5000 };
    await choose("30d");
    await wait(5000);
    expect(element("runs-failed")?.textContent).toBe(
      "The runs could not be loaded. Click the refresh button at the top to try again, or choose a shorter period."
    );
  });

  it("stays quiet when it is not on the screen", async () => {
    answers = {
      "rpc-usage": () => new Response(null, { status: 500 }),
      facets: () => new Response(null, { status: 500 }),
    };
    await open();
    await act(async () => refreshButton().click());
    expect(beside()).toBe("Updated just now");
    expect(toastError).not.toHaveBeenCalled();
    nav.chart = "rpc";
    await open();
    expect(stateOf("rpc")).toBe("failed");
    expect(beside()).toBe("Not all loaded");
  });
});

describe("an empty period", () => {
  const empty = (): Response =>
    Response.json({
      ...(body("summary", "/?range=24h") as object),
      totalRuns: 0,
      successCount: 0,
    });

  it("is not kept as the answer for one that fails", async () => {
    answers = { summary: empty };
    await open();
    expect(text()).toContain("No executions yet");
    all(() => new Response(null, { status: 500 }));
    await choose("30d");
    await wait(0);
    expect(text()).not.toContain("No executions yet");
    expect(states()).toEqual(["failed", "failed", "failed"]);
  });

  it("keeps the focus on Refresh, which changes nothing while it loads", async () => {
    answers = { summary: empty };
    await open();
    refreshButton().focus();
    slowly(2000);
    await act(async () => refreshButton().click());
    expect(text()).toContain("No executions yet");
    expect(document.activeElement).toBe(refreshButton());
    // A browser takes the focus from a disabled button; jsdom does not.
    expect(refreshButton().hasAttribute("disabled")).toBe(false);
    await wait(2000);
    expect(document.activeElement).toBe(refreshButton());
  });
});

describe("an update", () => {
  it("that fails keeps the numbers and tells it once", async () => {
    await open();
    act(() => streams.at(-1)?.onerror?.());
    answers = { "time-series": () => new Response(null, { status: 500 }) };
    await wait(10_000);
    expect(states()).toEqual(["loaded", "loaded", "loaded"]);
    expect(toastError.mock.calls.map(([message]) => message)).toEqual([
      "The chart could not be updated.",
    ]);
    // The age is the chart's, not that of the cards that were just loaded.
    expect(beside()).toBe("Updated 10s ago");
    await wait(20_000);
    expect(toastError).toHaveBeenCalledTimes(1);
    await act(async () => refreshButton().click());
    expect(toastError).toHaveBeenCalledTimes(2);
    answers = {};
    await wait(60_000);
    answers = { "time-series": () => new Response(null, { status: 500 }) };
    await wait(20_000);
    expect(toastError).toHaveBeenCalledTimes(3);
  });

  it("names every part that failed in one message", async () => {
    await open();
    all(() => new Response(null, { status: 500 }));
    await act(async () => refreshButton().click());
    expect(toastError.mock.calls).toEqual([
      [
        "The numbers, the chart, and the runs could not be updated.",
        expect.anything(),
      ],
    ]);
  });

  it("keeps the message of a failed part until it succeeds", async () => {
    answers = { "time-series": () => new Response(null, { status: 500 }) };
    await open();
    act(() => streams.at(-1)?.onerror?.());
    slowly(500);
    await wait(20_000);
    expect(asked("time-series")).toHaveLength(2);
    expect(stateOf("chart")).toBe("failed");
    await wait(500);
    expect(stateOf("chart")).toBe("failed");
    answers = {};
    await wait(45_000);
    expect(stateOf("chart")).toBe("loaded");
  });

  it.each(["new-run", "run-updated"])(
    "after %s never stops a load, and comes once when it has ended",
    async (type) => {
      await open();
      slowly(20_000);
      await choose("30d");
      vi.mocked(fetch).mockClear();
      for (let second = 0; second < 19; second += 1) {
        await event(type);
        await wait(1000);
      }
      expect(asked("summary")).toEqual([]);
      delays = {};
      await wait(1000);
      expect(text()).toContain("run-30d");
      expect(asked("summary")).toHaveLength(1);
      await wait(60_000);
      expect(asked("summary")).toHaveLength(1);
    }
  );

  it("waits for a page the reader turned to", async () => {
    await open();
    delays = { runs: 3000 };
    await next();
    await event("run-updated");
    await wait(2000);
    expect(asked("summary")).toHaveLength(1);
    delays = {};
    await wait(1000);
    expect(asked("summary")).toHaveLength(2);
    expect(asked("runs").at(-1)).toContain("page=2");
  });

  it("keeps the page the reader is on", async () => {
    await open();
    await act(async () =>
      container.querySelector<HTMLElement>('[aria-label="Next page"]')?.click()
    );
    await wait(0);
    expect(store.get(analyticsRunsAtom)?.page).toBe(2);
    await event("run-updated");
    await wait(0);
    expect(asked("runs").at(-1)).toContain("page=2");
    expect(store.get(analyticsRunsAtom)?.page).toBe(2);
  });

  it("from the live connection replaces only the cards", async () => {
    await open();
    await wait(60_000);
    await event("summary", body("summary", "/?range=7d"));
    expect(text()).toContain("107");
    expect(beside()).toBe("Updated 1m ago");
    // One of the connection before belongs to the period before.
    const before = streams.at(-1);
    slowly(3000);
    await choose("30d");
    const data = body("summary", "/?range=24h");
    await act(async () =>
      before?.onmessage?.({ data: JSON.stringify({ type: "summary", data }) })
    );
    expect(stateOf("cards")).toBe("loading");
    await choose("24h");
    await wait(3000);
    await event("summary", body("summary", "/?range=7d"));
    // An unreadable one changes nothing.
    await event("summary", {});
    expect(text()).toContain("107");
  });
});

describe("the requests", () => {
  it("are sent once while they are on their way", async () => {
    slowly(20_000);
    await open();
    await act(async () => refreshButton().click());
    await act(async () => refreshButton().click());
    for (const endpoint of EVERY) {
      expect(asked(endpoint)).toHaveLength(1);
    }
    await wait(20_000);
    expect(states()).toEqual(["loaded", "loaded", "loaded"]);
  });

  it("do not include the networks", async () => {
    await open();
    expect(
      vi
        .mocked(fetch)
        .mock.calls.map(([target]) => String(target))
        .join()
    ).not.toContain("/networks");
  });

  it.each([500, 503])(
    "for another filter that fail with %i leave no rows of the one before",
    async (status) => {
      await open();
      answers = { runs: () => Response.json({ error: "Late" }, { status }) };
      await act(async () => store.set(analyticsNetworkFiltersAtom, ["1"]));
      await wait(0);
      expect(stateOf("runs")).toBe("failed");
      expect(text()).not.toContain("run-24h");
      expect(spoken()).toBe("Not all loaded.");
    }
  );

  it("asked with Refresh forget a later page that failed", async () => {
    await open();
    const failing = (status: number) => ({
      runs: () => Response.json({ error: "Late" }, { status }),
    });
    answers = failing(503);
    await next();
    await wait(0);
    expect(text()).toContain("Late");
    expect(colorBeside()).toBe("yellow");
    answers = failing(500);
    await act(async () => refreshButton().click());
    await wait(0);
    expect(stateOf("runs")).toBe("failed");
    expect(text()).not.toContain("Late");
  });

  it("for another filter keep a page that was read before the failure", async () => {
    await open();
    answers = { runs: () => new Response(null, { status: 500 }) };
    delays = { runs: 5000 };
    await act(async () => store.set(analyticsNetworkFiltersAtom, ["1"]));
    answers = {};
    delays = {};
    await wait(1);
    await next();
    await wait(1);
    await act(async () =>
      container
        .querySelector<HTMLElement>('[aria-label="Previous page"]')
        ?.click()
    );
    await wait(6000);
    expect(stateOf("runs")).toBe("loaded");
  });

  it("for another filter leave the running cards and charts alone", async () => {
    slowly(20_000);
    await open();
    await wait(10_000);
    await act(async () => store.set(analyticsNetworkFiltersAtom, ["1"]));
    expect(asked("summary")).toHaveLength(1);
    expect(asked("runs")).toHaveLength(2);
    await wait(10_000);
    expect(states()).toEqual(["loaded", "loaded", "loading"]);
  });

  it.each([
    ["AUTH", 401, {}, "Sign in to view analytics"],
    ["ORG", 400, { error: "No active organization" }, "Organization required"],
    ["ORG", 404, { error: "Organization not found" }, "Organization required"],
  ])("end at the %s screen after %i", async (_gate, status, error, title) => {
    all(() => Response.json(error, { status }));
    await open();
    await wait(120_000);
    expect(text()).toContain(title);
    // Once at first, and once more for the session.
    expect(asked("summary")).toHaveLength(2);
  });
});

describe("the filter counts", () => {
  const panel = (name: string): HTMLElement | null =>
    document.querySelector(`[data-testid="filter-${name}-panel"]`);
  const click = (name: string): Promise<void> =>
    act(async () => element(`filter-${name}`)?.click());

  it("are not shown while they load, nor after they failed", async () => {
    await open();
    await click("status");
    expect(panel("status")?.textContent).toContain("124");
    delays = { facets: 2000 };
    answers = { facets: () => new Response(null, { status: 500 }) };
    await choose("30d");
    expect(panel("status")?.textContent).not.toMatch(/\d/);
    await wait(2000);
    expect(panel("status")?.textContent).not.toMatch(/\d/);
    expect(panel("status")?.textContent).toContain(
      "The counts could not be loaded."
    );
  });

  it("load again after the period was changed and changed back", async () => {
    await open();
    delays = { facets: 2000 };
    await click("network");
    await click("network");
    await choose("7d");
    await wait(2000);
    await choose("24h");
    await click("network");
    await wait(2000);
    expect(panel("network")?.textContent).toContain(
      "No networks in this period"
    );
  });

  it("of the period before never arrive under a new one", async () => {
    answers = {
      facets: () =>
        Response.json({ statusCounts: {}, networkCounts: { 1: 7 } }),
    };
    delays = { facets: 3000 };
    await open();
    await click("network");
    await choose("30d");
    await wait(3000);
    expect(panel("network")?.textContent).toContain("Loading networks...");
  });

  it("stay after a choice in the same filter", async () => {
    answers = {
      facets: () =>
        Response.json({ statusCounts: {}, networkCounts: { 1: 7, 8453: 5 } }),
    };
    await open();
    await click("network");
    await wait(0);
    await act(async () => store.set(analyticsNetworkFiltersAtom, ["1"]));
    await click("network");
    delays = { facets: 2000 };
    await click("network");
    expect(panel("network")?.textContent).toMatch(/7.*5|5.*7/);
    expect(panel("network")?.textContent).not.toContain("Loading");
  });

  it("keep the focus in their panel after Retry", async () => {
    await open();
    answers = { facets: () => new Response(null, { status: 500 }) };
    await click("network");
    await wait(0);
    const retry = [
      ...(panel("network")?.querySelectorAll("button") ?? []),
    ].find((button) => button.textContent === "Retry");
    retry?.focus();
    delays = { facets: 2000 };
    await act(async () => retry?.click());
    expect(retry?.isConnected).toBe(false);
    expect(document.activeElement).toBe(panel("network"));
  });

  it("say that there are no networks only when that was the answer", async () => {
    await open();
    delays = { facets: 2000 };
    await click("network");
    expect(panel("network")?.textContent).toContain("Loading networks...");
    expect(panel("network")?.textContent).not.toContain("No networks");
    await wait(2000);
    expect(panel("network")?.textContent).toContain(
      "No networks in this period"
    );
    await click("network");
    answers = { facets: () => new Response(null, { status: 500 }) };
    await choose("30d");
    await wait(2000);
    await click("network");
    await wait(2000);
    expect(panel("network")?.textContent).toContain(
      "The counts could not be loaded."
    );
    expect(panel("network")?.textContent).not.toMatch(/No networks|Loading/);
  });
});

describe("another page of the runs", () => {
  it("does not hold back the list of a new period", async () => {
    await open();
    delays = { runs: 30_000 };
    await next();
    delays = {};
    await choose("7d");
    await wait(0);
    expect(store.get(analyticsPageLoadingAtom)).toBe(false);
    expect(toastError).not.toHaveBeenCalled();
    expect(text()).toContain("run-7d");
    await wait(30_000);
    expect(store.get(analyticsRunsAtom)?.page).toBe(1);
    expect(text()).not.toContain("run-24h");
  });

  it("is dropped when the reader leaves Analytics", async () => {
    await open();
    delays = { runs: 3000 };
    await next();
    await act(async () => root.render(<Provider store={store} />));
    expect(store.get(analyticsPageLoadingAtom)).toBe(false);
    delays = {};
    await choose("30d");
    await open();
    await wait(3000);
    expect(store.get(analyticsRunsAtom)?.page).toBe(1);
    expect(text()).toContain("run-30d");
  });

  it("stays when the first page fails later", async () => {
    await open();
    answers = {
      runs: () => Response.json({ error: "Too long" }, { status: 503 }),
    };
    delays = { runs: 3000 };
    await act(async () => store.set(analyticsNetworkFiltersAtom, ["1"]));
    answers = {};
    delays = { runs: 500 };
    const late = vi.mocked(fetch).mock.calls.length;
    await next();
    expect(vi.mocked(fetch).mock.calls.length).toBe(late + 1);
    await wait(500);
    expect(store.get(analyticsRunsAtom)?.page).toBe(2);
    await wait(5000);
    expect(stateOf("runs")).toBe("loaded");
    expect(store.get(analyticsRunsAtom)?.page).toBe(2);
  });

  it("stays when a refresh of the first page ends later", async () => {
    await open();
    delays = { runs: 3000 };
    await act(async () => refreshButton().click());
    delays = {};
    await next();
    await wait(3000);
    expect(store.get(analyticsRunsAtom)?.page).toBe(2);
  });

  it("opens the sign-in screen when the session has ended", async () => {
    await open();
    all(() => new Response(null, { status: 401 }));
    await next();
    await wait(0);
    expect(text()).toContain("Sign in to view analytics");
  });
});

describe("the organization", () => {
  it("that is gone opens the screen for it, until there is one", async () => {
    auth.organization = { data: null };
    await open();
    expect(text()).toContain("Organization required");
    expect(asked("summary")).toHaveLength(0);
    auth.organization = { data: { id: "org" } };
    slowly(1000);
    await open();
    expect(states()).toEqual(["loading", "loading", "loading"]);
    await wait(1000);
    expect(states()).toEqual(["loaded", "loaded", "loaded"]);
  });

  it("is not missing while it loads", async () => {
    auth.organization = { data: null, isPending: true };
    await open();
    expect(text()).not.toContain("Organization required");
  });

  it("that is new does not wait for a page of the one before", async () => {
    await open();
    delays = { runs: 30_000 };
    await next();
    delays = {};
    auth.organization = { data: { id: "other" } };
    await open();
    expect(store.get(analyticsPageLoadingAtom)).toBe(false);
  });

  it("that could not be read is not taken for none", async () => {
    auth.organization = { data: null };
    orgLoadFailed.current = true;
    await open();
    orgLoadFailed.current = false;
    expect(text()).not.toContain("Organization required");
  });

  it("after a lost one shows its failure, not the screen", async () => {
    all(() =>
      Response.json({ error: "Organization not found" }, { status: 404 })
    );
    await open();
    expect(text()).toContain("Organization required");
    all(() => new Response(null, { status: 500 }));
    auth.organization = { data: { id: "other" } };
    await open();
    expect(states()).toEqual(["failed", "failed", "failed"]);
  });
});

describe("a session that ends", () => {
  it("while a run is not finished stops the row updates", async () => {
    answers = {
      runs: () => {
        const answer = body("runs", "/?range=24h") as {
          runs: Record<string, unknown>[];
        };
        answer.runs[0].status = "running";
        answer.runs[0].completedAt = null;
        return Response.json(answer);
      },
    };
    await open();
    all(() => new Response(null, { status: 401 }));
    await wait(120_000);
    expect(text()).toContain("Sign in to view analytics");
    // The first load, one update, and one more for the session.
    expect(asked("runs")).toHaveLength(3);
  });

  it("stops the running requests and the live connection", async () => {
    await open();
    const { close } = streams.at(-1) as unknown as { close: () => void };
    slowly(5000);
    answers = { runs: () => new Response(null, { status: 401 }) };
    delays.runs = 1000;
    await choose("30d");
    await wait(1000);
    const running = vi
      .mocked(fetch)
      .mock.calls.filter(([target]) =>
        /(summary|time-series|rpc-usage).*range=30d/.test(String(target))
      )
      .slice(0, 3);
    expect(running.map(([, init]) => init?.signal?.aborted)).toEqual([
      true,
      true,
      true,
    ]);
    expect(close).toHaveBeenCalled();
  });

  it("is noticed when a filter loads its counts", async () => {
    await open();
    answers = { facets: () => new Response(null, { status: 401 }) };
    await act(async () => element("filter-network")?.click());
    await wait(0);
    expect(text()).toContain("Sign in to view analytics");
  });

  it("and starts again soon after loads everything", async () => {
    all(() => new Response(null, { status: 401 }));
    await open();
    await wait(4000);
    expect(text()).toContain("Sign in to view analytics");
    answers = {};
    auth.session = { data: { user: { id: "u", isAnonymous: false } } };
    await open();
    expect(states()).toEqual(["loaded", "loaded", "loaded"]);
  });

  it("for some requests only does not ask without a pause", async () => {
    answers = { runs: () => new Response(null, { status: 401 }) };
    delays = { runs: 100 };
    await open();
    // In small steps, so that the page is drawn between the answers.
    for (let step = 0; step < 30; step += 1) {
      await wait(100);
    }
    expect(asked("summary").length).toBeLessThanOrEqual(2);
  });
});

describe("a screen reader", () => {
  it("hears the start, a long wait and the end, but no automatic update", async () => {
    await open();
    slowly(6000);
    await choose("30d");
    expect(spoken()).toBe("Loading analytics.");
    await wait(5000);
    expect(spoken()).toMatch(/^Still loading\./);
    await wait(1000);
    expect(spoken()).toBe("Loading finished.");
    act(() => streams.at(-1)?.onerror?.());
    await wait(12_000);
    expect(spoken()).toBe("Loading finished.");
    all(() => new Response(null, { status: 500 }));
    delays = {};
    await choose("7d");
    await wait(0);
    expect(spoken()).toBe("Not loaded.");
    // The next update loads what was missing.
    answers = {};
    act(() => streams.at(-1)?.onerror?.());
    await wait(60_000);
    expect(states()).toEqual(["loaded", "loaded", "loaded"]);
    expect(spoken()).toBe("");
  });

  it("hears that a refresh failed, until an update succeeds", async () => {
    await open();
    answers = { "time-series": () => new Response(null, { status: 500 }) };
    await act(async () => refreshButton().click());
    await wait(0);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(spoken()).toBe("Not updated.");
    answers = {};
    act(() => streams.at(-1)?.onerror?.());
    await wait(60_000);
    expect(spoken()).toBe("");
  });
});
