// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isLowLatencyLocked,
  StartupFilter,
  toggleLatency,
} from "@/components/analytics/startup-filter";
import { buildRunsQuery, type LatencyFilter } from "@/lib/analytics/runs-query";
import {
  analyticsFacetStateAtom,
  analyticsFacetsAtom,
  analyticsLatencyFiltersAtom,
} from "@/lib/atoms/analytics";

const state = vi.hoisted(() => ({ locked: true, isOwner: true }));
const load = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-features", () => ({
  useFeatureLock: () => ({
    locked: state.locked,
    canOffer: true,
    feature: { requiredPlan: "pro" },
  }),
}));
vi.mock("@/lib/hooks/use-organization", () => ({
  useActiveMember: () => ({ isOwner: state.isOwner }),
}));
vi.mock("@/components/analytics/use-lazy-facet", () => ({
  useLazyFacet: () => load,
}));
vi.mock("@/components/billing/low-latency-upgrade", () => ({
  LowLatencyUpgradeDialog: () => <div data-testid="upgrade-dialog" />,
}));

describe("choosing latencies", () => {
  it.each<[LatencyFilter[], LatencyFilter, LatencyFilter[]]>([
    [[], "low-latency", ["low-latency"]],
    [["low-latency"], "low-latency", []],
    [["low-latency"], "missed", ["low-latency", "missed"]],
    // Standard holds the missed runs, so choosing it replaces them.
    [["missed"], "standard", ["standard"]],
    [["missed"], "missed", []],
    // The part shows as checked under Standard, and unticking it clears both.
    [["standard"], "missed", []],
    [["low-latency", "standard"], "standard", ["low-latency"]],
  ])("%j, then %s, is %j", (chosen, value, expected) => {
    expect(toggleLatency(chosen, value)).toEqual(expected);
  });
});

describe("the locked option", () => {
  const locked = {
    planLacksIt: true,
    countsLoaded: true,
    count: 0,
    selected: false,
  };
  it("needs all four: plan, loaded counts, no runs, not chosen", () => {
    expect(isLowLatencyLocked(locked)).toBe(true);
    for (const change of [
      { planLacksIt: false },
      { countsLoaded: false },
      { count: 1 },
      { selected: true },
    ]) {
      expect(isLowLatencyLocked({ ...locked, ...change })).toBe(false);
    }
  });
});

describe("the request", () => {
  it("sends each choice, and drops both for the counts beside them", () => {
    const input = {
      range: "7d" as const,
      latencies: ["low-latency", "missed"] as LatencyFilter[],
      startup: "over5s" as const,
    };
    const query = new URLSearchParams(buildRunsQuery(input));
    expect(query.getAll("startType")).toEqual(["low-latency"]);
    expect(query.get("lowLatencyMissed")).toBe("true");
    expect(query.get("startupMin")).toBe("5001");
    expect(query.get("startupMax")).toBeNull();
    const counts = buildRunsQuery({ ...input, omitStartup: true });
    expect(counts).not.toMatch(/start|Latency/);
  });
});

describe("the Startup filter", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: ReturnType<typeof createStore>;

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
    load.mockClear();
    Object.assign(state, { locked: true, isOwner: true });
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

  function open(loaded: boolean, count = 0): void {
    store.set(analyticsFacetStateAtom, { startup: { loaded, error: null } });
    store.set(analyticsFacetsAtom, (current) => ({
      ...current,
      startTypeCounts: { "low-latency": count, standard: 1238 },
    }));
    act(() =>
      root.render(
        <Provider store={store}>
          <StartupFilter />
        </Provider>
      )
    );
    expect(load).not.toHaveBeenCalled();
    act(() => container.querySelector("button")?.click());
    expect(load).toHaveBeenCalledTimes(1);
  }

  function row(name: string): HTMLButtonElement {
    const found = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith(name)
    );
    if (!found) {
      throw new Error(`no row ${name}`);
    }
    return found;
  }

  it("opens the upgrade dialog from the locked option and chooses nothing", () => {
    open(true);
    expect(row("Low latency").textContent).toContain("Paid plan");
    act(() => row("Low latency").click());
    expect(
      document.querySelector('[data-testid="upgrade-dialog"]')
    ).not.toBeNull();
    expect(store.get(analyticsLatencyFiltersAtom)).toEqual([]);
  });

  it("tells others who can upgrade, and opens nothing", () => {
    state.isOwner = false;
    open(true);
    expect(row("Low latency").textContent).toContain("owner");
    act(() => row("Low latency").click());
    expect(document.querySelector('[data-testid="upgrade-dialog"]')).toBeNull();
    expect(store.get(analyticsLatencyFiltersAtom)).toEqual([]);
  });

  it("is a normal option while counts load, and when there are such runs", () => {
    open(false);
    expect(row("Low latency").textContent).toBe("Low latency");
    act(() => row("Low latency").click());
    expect(store.get(analyticsLatencyFiltersAtom)).toEqual(["low-latency"]);
  });

  it("shows formatted counts, the full spoken name, and only Clear", () => {
    open(true, 3);
    expect(row("Low latency").textContent).toBe("Low latency3");
    expect(row("Standard latency").textContent).toContain("1,238");
    expect(document.body.textContent).toContain(
      "Standard latency used instead of Low latency"
    );
    expect(document.body.textContent).not.toContain("Select all");
  });

  it("asks again after a failure, with the server's words", () => {
    open(true);
    act(() =>
      store.set(analyticsFacetStateAtom, {
        startup: { loaded: false, error: "This took too long." },
      })
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "This took too long."
    );
    act(() => row("Retry").click());
    expect(load).toHaveBeenCalledTimes(2);
  });
});
