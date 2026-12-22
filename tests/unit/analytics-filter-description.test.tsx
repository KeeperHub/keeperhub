// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilterCheckbox } from "@/components/analytics/filter-popover";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // Radix measures a tooltip's trigger with an observer jsdom does not have.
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
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe("FilterCheckbox description", () => {
  it("shows what the row means when it gets focus", async () => {
    act(() =>
      root.render(
        <FilterCheckbox
          checked={false}
          description="The run failed on a provider KeeperHub runs on."
          label="Provider"
          onToggle={() => undefined}
        />
      )
    );
    const row = container.querySelector("button");
    expect(document.body.textContent).not.toContain("a provider KeeperHub");
    await act(async () => {
      row?.focus();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.body.textContent).toContain(
      "The run failed on a provider KeeperHub runs on."
    );
  });

  it("renders a plain row without one", () => {
    act(() =>
      root.render(
        <FilterCheckbox checked label="Success" onToggle={() => undefined} />
      )
    );
    expect(container.querySelector("button")?.dataset.state).toBeUndefined();
  });
});
