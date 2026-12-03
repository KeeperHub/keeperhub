// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/lib/api-client", () => ({
  api: { workflow: { import: vi.fn() } },
  WORKFLOW_SAVE_ERROR_TOAST: {},
  workflowSaveErrorMessage: (_e: unknown, fallback: string) => fallback,
}));
vi.mock("@/lib/client/needs-sender-toast", () => ({
  toastStepsNeedingSender: vi.fn(),
}));

import { WorkflowIOOverlay } from "@/components/overlays/workflow-io-overlay";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const onExport = vi.fn();
let setOpenFromTest: (open: boolean) => void = () => undefined;

function Harness(): React.ReactElement {
  const [open, setOpen] = useState(true);
  setOpenFromTest = setOpen;
  return (
    <WorkflowIOOverlay onExport={onExport} onOpenChange={setOpen} open={open} />
  );
}

function exportButton(): HTMLButtonElement {
  const button = [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent === "Export JSON"
  );
  if (!button) {
    throw new Error("Export JSON button not found");
  }
  return button as HTMLButtonElement;
}

describe("WorkflowIOOverlay export option", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    onExport.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("exports with ids removed unless ticked, and resets after each export", () => {
    act(() => root.render(<Harness />));

    act(() => exportButton().click());
    expect(onExport).toHaveBeenLastCalledWith({ keepConnectionIds: false });

    act(() => setOpenFromTest(true));
    const checkbox = document.body.querySelector(
      '[role="checkbox"]'
    ) as HTMLElement;
    act(() => checkbox.click());
    act(() => exportButton().click());
    expect(onExport).toHaveBeenLastCalledWith({ keepConnectionIds: true });

    act(() => setOpenFromTest(true));
    act(() => exportButton().click());
    expect(onExport).toHaveBeenLastCalledWith({ keepConnectionIds: false });
  });

  it("resets when the dialog closes without exporting", () => {
    act(() => root.render(<Harness />));
    const checkbox = document.body.querySelector(
      '[role="checkbox"]'
    ) as HTMLElement;
    act(() => checkbox.click());
    act(() => setOpenFromTest(false));
    act(() => setOpenFromTest(true));
    act(() => exportButton().click());
    expect(onExport).toHaveBeenLastCalledWith({ keepConnectionIds: false });
  });
});
