// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { lock, member } = vi.hoisted(() => ({
  lock: {
    locked: false,
    feature: { id: "automation.low-latency-start", requiredPlan: "pro" },
  },
  member: { isOwner: true },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/hooks/use-organization", () => ({
  useActiveMember: () => member,
}));
vi.mock("@/hooks/use-features", () => ({
  useFeatureLock: () => lock,
  useFeatures: () => ({ snapshot: null, loading: false }),
}));
// Radix opens its list with pointer events jsdom does not have.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    children,
    onValueChange,
    open,
  }: {
    children: React.ReactNode;
    onValueChange: (value: string) => void;
    open?: boolean;
  }) => (
    <div data-open={open}>
      <button onClick={() => onValueChange("low-latency")} type="button">
        choose low
      </button>
      {children}
    </div>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  SelectItem: ({
    children,
    description,
    aside,
  }: {
    children: React.ReactNode;
    description?: React.ReactNode;
    aside?: React.ReactNode;
  }) => (
    <div>
      {children}
      {description}
      {aside}
    </div>
  ),
  SelectTrigger: ({ children, ...props }: React.ComponentProps<"button">) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  SelectValue: () => null,
}));

import { TriggerConfig } from "@/components/workflow/config/trigger-config";
import {
  focusStartupLatencyAtom,
  isWorkflowOwnerAtom,
  isWorkflowViewerAtom,
} from "@/lib/workflow/store";

let container: HTMLDivElement;
let root: Root;
let store: ReturnType<typeof createStore>;
const onUpdateConfig = vi.fn();

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = vi.fn();
  Object.assign(lock, { locked: false });
  member.isOwner = true;
  store = createStore();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

function show(
  executionPriority?: string,
  triggerType = "Pyth Price",
  disabled = false
): void {
  act(() => {
    root.render(
      <Provider store={store}>
        <TriggerConfig
          config={{ triggerType, executionPriority }}
          disabled={disabled}
          onUpdateConfig={onUpdateConfig}
        />
      </Provider>
    );
  });
}

function chooseLow(): void {
  const button = [...container.querySelectorAll("button")]
    .filter((candidate) => candidate.textContent === "choose low")
    .at(-1);
  act(() => button?.click());
}

describe("Startup latency", () => {
  it("saves Low latency on a plan that has it", () => {
    show();
    expect(container.textContent).toContain("Startup latency");
    expect(container.textContent).not.toContain("Paid plan");
    chooseLow();
    expect(onUpdateConfig).toHaveBeenCalledWith(
      "executionPriority",
      "low-latency"
    );
  });

  it("opens the upgrade window instead of saving when the plan lacks it", () => {
    lock.locked = true;
    show();
    expect(container.textContent).toContain("Paid plan");
    expect(container.textContent).toContain(
      "Low latency comes with every paid plan."
    );
    chooseLow();
    expect(onUpdateConfig).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      "Low latency requires a paid plan"
    );
  });

  it("opens no upgrade window for who cannot manage billing", () => {
    lock.locked = true;
    member.isOwner = false;
    show();
    expect(container.textContent).toContain(
      "Only organization owners can upgrade the plan."
    );
    chooseLow();
    expect(onUpdateConfig).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(
      "Low latency requires a paid plan"
    );
  });

  it("says when a saved Low latency is not in the plan", () => {
    lock.locked = true;
    show("low-latency");
    expect(container.textContent).toContain(
      "Your plan does not include Low latency, so runs use Standard latency."
    );
    expect(container.textContent).toContain("Get Low latency");
    expect(container.textContent).not.toContain("Upgrade");
  });

  it("says nothing about the reader's plan on another organization's workflow", () => {
    lock.locked = true;
    store.set(isWorkflowOwnerAtom, false);
    show("low-latency");
    expect(container.textContent).not.toContain("Your plan");
    expect(container.textContent).not.toContain("Get Low latency");
  });

  it("tells a viewer what the plan lacks, without a button", () => {
    lock.locked = true;
    store.set(isWorkflowOwnerAtom, false);
    store.set(isWorkflowViewerAtom, true);
    show("low-latency");
    expect(container.textContent).toContain(
      "Your plan does not include Low latency"
    );
    expect(container.textContent).not.toContain("Get Low latency");
  });

  it("does not name owners to a member on a plan that has it", () => {
    member.isOwner = false;
    show();
    expect(container.textContent).not.toContain("organization owners");
  });

  it("stays closed when the reader came on their own", () => {
    show();
    expect(container.querySelector('[data-open="true"]')).toBeNull();
  });

  it("takes the focus and opens when a run sent the reader here, once", () => {
    store.set(focusStartupLatencyAtom, true);
    show();
    expect(document.activeElement?.id).toBe("executionPriority");
    expect(container.querySelector('[data-open="true"]')).not.toBeNull();
    expect(store.get(focusStartupLatencyAtom)).toBe(false);
  });

  it("stays closed on arrival while it cannot be changed", () => {
    store.set(focusStartupLatencyAtom, true);
    show(undefined, undefined, true);
    expect(container.querySelector('[data-open="true"]')).toBeNull();
  });

  it("is only on triggers that support it", () => {
    show(undefined, "Webhook");
    expect(container.textContent).not.toContain("Startup latency");
  });
});
