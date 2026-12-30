// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunsFilters } from "@/components/analytics/runs-filters";
import { FAILURE_KINDS } from "@/lib/analytics/failure-kinds";
import { STATUS_DISPLAY } from "@/lib/analytics/status-display";

// The other filters load chains and counts; this suite reads the Status filter only.
vi.mock("@/lib/hooks/use-chain-display", () => ({
  ChainDisplayProvider: ({ children }: { children: React.ReactNode }) =>
    children,
  useChainDisplay: () => ({ name: (id: string) => id }),
}));
vi.mock("@/components/analytics/use-lazy-facet", () => ({
  useLazyFacet: () => () => undefined,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  // Radix measures popovers and tooltips with an observer jsdom does not have.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {
        // jsdom does no layout
      }
      unobserve(): void {
        // jsdom does no layout
      }
      disconnect(): void {
        // jsdom does no layout
      }
    }
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe("Status filter error rows", () => {
  it("names each kind with its hint under it, readable without hover", () => {
    act(() => root.render(<RunsFilters />));
    const trigger = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Status")
    );
    act(() => {
      trigger?.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0 })
      );
      trigger?.click();
    });
    const rows = [...document.querySelectorAll("button")];
    // The badges' words, one row for each status.
    for (const { label } of Object.values(STATUS_DISPLAY)) {
      expect(rows.filter((b) => b.textContent?.startsWith(label))).toHaveLength(
        1
      );
    }
    for (const kind of FAILURE_KINDS) {
      const row = rows.find((b) =>
        b.textContent?.startsWith(STATUS_DISPLAY[kind.status].label)
      );
      expect(row?.textContent).toContain(kind.hint);
      // A Radix tooltip trigger: the full description opens on hover or focus.
      expect(row?.dataset.state).toBe("closed");
    }
  });
});
