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
  const startedAt = new Date().toISOString();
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

async function render(runs: UnifiedRun[]): Promise<HTMLTableRowElement[]> {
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
  return [...container.querySelectorAll<HTMLTableRowElement>("tbody > tr")];
}

const BADGE = '[data-testid="analytics-run-deleted-badge"]';

describe("runs of a deleted workflow in the Analytics runs table", () => {
  it("keeps the name, adds a Deleted marker and drops the workflow link", async () => {
    const [row] = await render([
      run("r1", { workflowName: "Gone Flow", workflowDeleted: true }),
    ]);
    expect(row.textContent).toContain("Gone Flow");
    expect(row.querySelector(BADGE)?.textContent).toBe("Deleted");
    expect(row.querySelector('a[href^="/workflows/"]')).toBeNull();
    expect(row.textContent).toContain("900");
  });

  it("links a live workflow and shows no marker", async () => {
    const [row] = await render([run("r1", { workflowDeleted: false })]);
    expect(row.querySelector(BADGE)).toBeNull();
    expect(row.querySelector("a")?.getAttribute("href")).toBe(
      "/workflows/wf-a?tab=runs&run=r1"
    );
  });

  it("still marks the (Deleted) placeholder when the flag is absent", async () => {
    const [row] = await render([run("r1", { workflowName: "(Deleted)" })]);
    expect(row.querySelector(BADGE)).not.toBeNull();
    expect(row.querySelector('a[href^="/workflows/"]')).toBeNull();
  });

  it("still opens the run to its own steps", async () => {
    const [row] = await render([
      run("r1", { workflowName: "Gone Flow", workflowDeleted: true }),
    ]);
    await act(async () => {
      row.click();
    });
    expect(fetch).toHaveBeenCalledWith("/api/analytics/runs/r1/steps");
  });
});
