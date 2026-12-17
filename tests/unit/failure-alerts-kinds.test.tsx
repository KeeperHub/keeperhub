// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FailureKindsField,
  type FailureKindsValue,
  failureKindsText,
} from "@/components/failure-alerts/failure-kinds";
import {
  rebaseRules,
  rulesDirty,
  rulesDraftFrom,
} from "@/components/failure-alerts/when-to-notify";

let container: HTMLDivElement;
let root: Root;
let changes: FailureKindsValue[];

function render(value: FailureKindsValue, disabled = false): void {
  act(() =>
    root.render(
      <FailureKindsField
        disabled={disabled}
        idPrefix="t"
        onChange={(next) => changes.push(next)}
        value={value}
      />
    )
  );
}

function box(kind: "user" | "external" | "system"): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(`#t-count-${kind}`);
  if (!el) {
    throw new Error(`no checkbox for ${kind}`);
  }
  return el;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  changes = [];
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("FailureKindsField", () => {
  it("shows User, External and System, with User always checked and locked", () => {
    render({ countExternal: false, countSystem: true });
    expect(box("user").getAttribute("aria-checked")).toBe("true");
    expect(box("user").disabled).toBe(true);
    expect(box("external").getAttribute("aria-checked")).toBe("false");
    expect(box("system").getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("User");
    expect(container.textContent).toContain("External");
    expect(container.textContent).toContain("System");
  });

  it("unchecks and checks External and System, keeping the other as it is", () => {
    render({ countExternal: true, countSystem: true });
    act(() => box("external").click());
    act(() => box("system").click());
    expect(changes).toEqual([
      { countExternal: false, countSystem: true },
      { countExternal: true, countSystem: false },
    ]);
  });

  it("never changes User, and nothing when disabled", () => {
    render({ countExternal: true, countSystem: true });
    act(() => box("user").click());
    render({ countExternal: true, countSystem: true }, true);
    act(() => box("external").click());
    act(() => box("system").click());
    expect(changes).toEqual([]);
  });

  it("uses the Analytics colour for each kind", () => {
    render({ countExternal: true, countSystem: true });
    const dot = (kind: string) =>
      container.querySelector(`[data-testid="t-count-${kind}"] .rounded-full`)
        ?.className;
    expect(dot("user")).toContain("bg-red-500");
    expect(dot("external")).toContain("bg-purple-500");
    expect(dot("system")).toContain("bg-amber-500");
  });
});

describe("failureKindsText", () => {
  it.each([
    [true, true, "User, External and System"],
    [false, true, "User and System"],
    [true, false, "User and External"],
    [false, false, "User"],
  ])("external %s, system %s -> %s", (countExternal, countSystem, text) => {
    expect(failureKindsText({ countExternal, countSystem })).toBe(text);
  });
});

describe("org rules draft", () => {
  const saved = {
    threshold: 3,
    timeLimitMinutes: 360,
    countExternal: true,
    countSystem: true,
    remindDaily: true,
    notifyRecovery: true,
  };

  it("is dirty when a kind changes", () => {
    const draft = rulesDraftFrom(saved);
    expect(rulesDirty(draft, saved)).toBe(false);
    expect(rulesDirty({ ...draft, countExternal: false }, saved)).toBe(true);
    expect(rulesDirty({ ...draft, countSystem: false }, saved)).toBe(true);
  });

  it("takes only the rules from a saved body", () => {
    const draft = rulesDraftFrom({ ...saved, version: 4 } as typeof saved);
    expect(Object.keys(draft).sort()).toEqual([
      "countExternal",
      "countSystem",
      "notifyRecovery",
      "remindDaily",
      "threshold",
      "timeLimitMinutes",
    ]);
  });

  it("moves an unedited kind to someone else's save and keeps an edited one", () => {
    const draft = { ...rulesDraftFrom(saved), countSystem: false };
    const after = { ...saved, countExternal: false, countSystem: true };
    expect(rebaseRules(draft, saved, after)).toMatchObject({
      countExternal: false,
      countSystem: false,
    });
  });
});
