// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const updateMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return { ...actual, api: { workflow: { update: updateMock } } };
});

import { WorkflowKeyField } from "@/components/workflow/workflow-key-field";
import { ApiError } from "@/lib/api-client";
import { WORKFLOW_KEY_ERROR_MESSAGE } from "@/lib/workflow/key-format";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  updateMock.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

type Options = { savedKey?: string | null; disabled?: boolean };

function render({ savedKey = null, disabled = false }: Options = {}): {
  onSaved: ReturnType<typeof vi.fn>;
} {
  const onSaved = vi.fn();
  act(() => {
    root.render(
      <WorkflowKeyField
        disabled={disabled}
        onSaved={onSaved}
        savedKey={savedKey}
        workflowId="wf_1"
      />
    );
  });
  return { onSaved };
}

function input(): HTMLInputElement {
  return container.querySelector(
    '[data-testid="workflow-key-input"]'
  ) as HTMLInputElement;
}

function errorText(): string | null {
  return (
    container.querySelector('[data-testid="workflow-key-error"]')
      ?.textContent ?? null
  );
}

async function typeAndBlur(value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  await act(async () => {
    input().focus();
    setter?.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input().blur();
  });
}

describe("WorkflowKeyField", () => {
  it("shows the saved key", () => {
    render({ savedKey: "payments/rebalance" });
    expect(input().value).toBe("payments/rebalance");
  });

  it("saves a valid key and reports it", async () => {
    updateMock.mockResolvedValue({});
    const { onSaved } = render();
    await typeAndBlur("payments/rebalance");
    expect(updateMock).toHaveBeenCalledWith("wf_1", {
      key: "payments/rebalance",
    });
    expect(onSaved).toHaveBeenCalledWith("payments/rebalance");
    expect(errorText()).toBeNull();
  });

  it("rejects a malformed key without calling the server", async () => {
    const { onSaved } = render();
    await typeAndBlur("Bad Key");
    expect(updateMock).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(errorText()).toBe(WORKFLOW_KEY_ERROR_MESSAGE);
    expect(input().getAttribute("aria-invalid")).toBe("true");
  });

  it("sends null when the input is cleared", async () => {
    updateMock.mockResolvedValue({});
    const { onSaved } = render({ savedKey: "payments/rebalance" });
    await typeAndBlur("");
    expect(updateMock).toHaveBeenCalledWith("wf_1", { key: null });
    expect(onSaved).toHaveBeenCalledWith(null);
  });

  it("does not save when the value is unchanged", async () => {
    render({ savedKey: "payments/rebalance" });
    await typeAndBlur("payments/rebalance");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("shows a friendly message for a duplicate key and keeps the saved value", async () => {
    updateMock.mockRejectedValue(new ApiError(409, "KEY_CONFLICT", "server"));
    const { onSaved } = render({ savedKey: "payments/rebalance" });
    await typeAndBlur("payments/other");
    expect(errorText()).toBe(
      "Another workflow in this organization already uses this key."
    );
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("shows the server's text for an invalid key", async () => {
    updateMock.mockRejectedValue(
      new ApiError(400, "INVALID_KEY", "server says no")
    );
    render();
    await typeAndBlur("ok-key");
    expect(errorText()).toBe("server says no");
  });

  it("is read-only when disabled", () => {
    render({ savedKey: "payments/rebalance", disabled: true });
    expect(input().disabled).toBe(true);
    expect(input().value).toBe("payments/rebalance");
  });
});
