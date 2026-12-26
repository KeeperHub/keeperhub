// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { RpcUsageView } from "@/components/analytics/rpc-usage-view";
import type { RpcUsageResponse, RpcUsageSummary } from "@/lib/analytics/types";
import {
  analyticsLoadingAtom,
  analyticsRpcUsageAtom,
} from "@/lib/atoms/analytics";

function usage(summary: Partial<RpcUsageSummary>): RpcUsageResponse {
  return {
    summary: {
      requests: 0,
      ownRequests: 0,
      platformRequests: 0,
      errors: 0,
      reverts: 0,
      timeouts: 0,
      rateLimited: 0,
      failovers: 0,
      avgLatencyMs: null,
      maxLatencyMs: null,
      wsConnects: 0,
      wsReconnects: 0,
      eventsReceived: 0,
      ...summary,
    },
    ownRpcOnlyChains: [],
    buckets: [],
    intervalMs: 3_600_000,
    breakdown: [],
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(response: RpcUsageResponse): void {
  const store = createStore();
  store.set(analyticsRpcUsageAtom, response);
  store.set(analyticsLoadingAtom, false);
  act(() => {
    root.render(
      <Provider store={store}>
        <RpcUsageView />
      </Provider>
    );
  });
}

function part(key: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(
    `[data-rpc-summary="${key}"]`
  );
  if (!element) {
    throw new Error(`no summary part ${key}`);
  }
  return element;
}

describe("RPC usage summary line", () => {
  it("keeps one decimal on the average, and none on a long maximum", () => {
    render(usage({ requests: 9, avgLatencyMs: 12_340, maxLatencyMs: 45_600 }));
    expect(part("latency").textContent).toBe("avg latency 12.3s, max 45s");
  });

  it("never rounds a share to an end it has not reached, and gives the exact figure on hover", () => {
    render(
      usage({
        requests: 135_066,
        ownRequests: 135_065,
        platformRequests: 1,
        errors: 3,
        reverts: 1381,
      })
    );

    expect(part("own").textContent).toBe(">99.9% on your endpoints");
    expect(part("own").dataset.exact).toBe(
      "135,065 of 135,066 requests (99.999%)"
    );
    expect(part("errors").textContent).toBe(
      "<0.1% errors (0 timeouts, 0 rate limited)"
    );
    expect(part("errors").dataset.exact).toBe("3 of 135,066 requests (0.002%)");
    expect(part("reverts").textContent).toBe("1,381 reverted calls");
  });

  it("shows no errors as 0% and leaves reverts out when there are none", () => {
    render(usage({ requests: 10, ownRequests: 10 }));

    expect(part("errors").textContent).toBe(
      "0% errors (0 timeouts, 0 rate limited)"
    );
    expect(part("errors").dataset.exact).toBe("0 of 10 requests (0%)");
    expect(container.querySelector('[data-rpc-summary="reverts"]')).toBeNull();
  });
});
