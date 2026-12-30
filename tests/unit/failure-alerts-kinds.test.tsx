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
  kindCountText,
  rebaseRules,
  rulesDirty,
  rulesDraftFrom,
} from "@/components/failure-alerts/when-to-notify";
import { FAILURE_KINDS, type FailureKind } from "@/lib/analytics/failure-kinds";
import { ERROR_KINDS } from "@/lib/analytics/status-display";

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

function box(kind: FailureKind): HTMLButtonElement {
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

const ALL_ON: FailureKindsValue = {
  countExternal: true,
  countSystem: true,
  countProvider: true,
};

describe("FailureKindsField", () => {
  it("shows every kind the Analytics filter has, with User always checked and locked", () => {
    render({ ...ALL_ON, countExternal: false });
    expect(box("user").getAttribute("aria-checked")).toBe("true");
    expect(box("user").disabled).toBe(true);
    expect(box("external").getAttribute("aria-checked")).toBe("false");
    expect(box("system").getAttribute("aria-checked")).toBe("true");
    expect(box("provider").getAttribute("aria-checked")).toBe("true");
    for (const kind of FAILURE_KINDS) {
      expect(container.textContent).toContain(kind.label);
    }
    expect(container.querySelectorAll('[role="checkbox"]')).toHaveLength(
      ERROR_KINDS.length
    );
  });

  it("unchecks each optional kind, keeping the others as they are", () => {
    render(ALL_ON);
    act(() => box("external").click());
    act(() => box("system").click());
    act(() => box("provider").click());
    expect(changes).toEqual([
      { ...ALL_ON, countExternal: false },
      { ...ALL_ON, countSystem: false },
      { ...ALL_ON, countProvider: false },
    ]);
  });

  it("never changes User, and nothing when disabled", () => {
    render(ALL_ON);
    act(() => box("user").click());
    render(ALL_ON, true);
    act(() => box("external").click());
    act(() => box("system").click());
    act(() => box("provider").click());
    expect(changes).toEqual([]);
  });

  it("uses the Analytics colour for each kind", () => {
    render(ALL_ON);
    const dot = (kind: string) =>
      container.querySelector(`[data-testid="t-count-${kind}"] .rounded-full`)
        ?.className;
    expect(dot("user")).toContain("bg-red-500");
    expect(dot("external")).toContain("bg-purple-500");
    expect(dot("system")).toContain("bg-amber-500");
    expect(dot("provider")).toContain("bg-pink-500");
  });
});

describe("failureKindsText", () => {
  it.each([
    [true, true, true, "User, External, System and Provider"],
    [false, true, true, "User, System and Provider"],
    [true, false, true, "User, External and Provider"],
    [true, true, false, "User, External and System"],
    [false, false, false, "User"],
  ])(
    "external %s, system %s, provider %s -> %s",
    (countExternal, countSystem, countProvider, text) => {
      expect(
        failureKindsText({ countExternal, countSystem, countProvider })
      ).toBe(text);
    }
  );
});

describe("org rules draft", () => {
  const saved = {
    threshold: 3,
    timeLimitMinutes: 360,
    countExternal: true,
    countSystem: true,
    countProvider: true,
    remindDaily: true,
    notifyRecovery: true,
  };

  it("is dirty when a kind changes", () => {
    const draft = rulesDraftFrom(saved);
    expect(rulesDirty(draft, saved)).toBe(false);
    expect(rulesDirty({ ...draft, countExternal: false }, saved)).toBe(true);
    expect(rulesDirty({ ...draft, countSystem: false }, saved)).toBe(true);
    expect(rulesDirty({ ...draft, countProvider: false }, saved)).toBe(true);
  });

  it("takes only the rules from a saved body", () => {
    const draft = rulesDraftFrom({ ...saved, version: 4 } as typeof saved);
    expect(Object.keys(draft).sort()).toEqual([
      "countExternal",
      "countProvider",
      "countSystem",
      "notifyRecovery",
      "remindDaily",
      "threshold",
      "timeLimitMinutes",
    ]);
  });

  it("moves an unedited kind to someone else's save and keeps an edited one", () => {
    const draft = { ...rulesDraftFrom(saved), countSystem: false };
    const after = {
      ...saved,
      countExternal: false,
      countSystem: true,
      countProvider: false,
    };
    expect(rebaseRules(draft, saved, after)).toMatchObject({
      countExternal: false,
      countSystem: false,
      countProvider: false,
    });
  });
});

describe("kindCountText", () => {
  it.each(FAILURE_KINDS.map((kind) => [kind.label, kind] as const))(
    "says %s always counts only when it has no setting",
    (_, kind) => {
      expect(kindCountText(kind).endsWith(" Always counted.")).toBe(
        kind.setting === null
      );
    }
  );
});
