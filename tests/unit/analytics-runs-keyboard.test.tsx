// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/hooks/use-features", () => ({
  useFeatureLock: () => ({
    locked: false,
    isPlanKnown: true,
    hasBilling: true,
  }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/analytics/project-drawer", () => ({
  ProjectDrawer: () => null,
}));

import { RunsTableContent } from "@/components/analytics/runs-table";
import type { UnifiedRun } from "@/lib/analytics/types";

function run(id: string, extra: Partial<UnifiedRun> = {}): UnifiedRun {
  const startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  return {
    id,
    source: "workflow",
    status: "success",
    startedAt,
    completedAt: startedAt,
    durationMs: 900,
    workflowId: "wf-a",
    workflowName: "Keeper",
    directType: null,
    network: null,
    networks: [],
    gasNetworks: [],
    gasCostWei: null,
    transactionHashes: [],
    gasUsedWei: null,
    totalSteps: 3,
    completedSteps: 3,
    error: null,
    errorCode: null,
    errorType: null,
    errorCategory: null,
    ...extra,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("[]", { status: 200 }))
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(runs: UnifiedRun[]): Promise<HTMLButtonElement[]> {
  await act(async () => {
    root.render(
      <RunsTableContent
        isEmpty={false}
        loading={false}
        pageLoading={false}
        runs={runs}
      />
    );
  });
  return [
    ...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
  ];
}

async function press(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.click();
  });
}

describe("opening rows of the Analytics runs table with the keyboard", () => {
  it("gives every row a button that names its run", async () => {
    const buttons = await render([
      run("r1"),
      run("r2", { status: "error", workflowName: "Payer" }),
      run("d1", {
        source: "direct",
        workflowId: null,
        workflowName: null,
        directType: "transfer",
      }),
    ]);
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Run of Keeper, Success, 5m ago",
      "Run of Payer, Failed, 5m ago",
      "Run of transfer, Success, 5m ago",
    ]);
  });

  it("opens and closes the row once per press, not again through the row", async () => {
    const [button] = await render([run("r1")]);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await press(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("No step logs available");
    expect(fetch).toHaveBeenCalledWith("/api/analytics/runs/r1/steps");
    await press(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("No step logs available");
  });

  it("still opens with a click anywhere on the row", async () => {
    const [button] = await render([run("r1")]);
    await act(async () => {
      button.closest("tr")?.click();
    });
    expect(button.getAttribute("aria-expanded")).toBe("true");
  });
});
