// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CustomWorkflowsList } from "@/components/failure-alerts/custom-workflows";
import type { OrgSettingsView } from "@/lib/notifications/failure-alerts/view-types";

type CustomWorkflow = OrgSettingsView["customWorkflows"][number];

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

function workflow(kinds: Partial<CustomWorkflow>): CustomWorkflow {
  return {
    id: "wf_1",
    name: "Keeper",
    pausedUntil: null,
    pauseUntilSuccess: false,
    threshold: null,
    timeLimitMinutes: null,
    customRecipients: false,
    customChannels: false,
    disableWorkflow: false,
    brokenMethods: 0,
    countExternal: null,
    countSystem: null,
    countProvider: null,
    ...kinds,
  };
}

describe("CustomWorkflowsList", () => {
  it.each([
    [
      { countExternal: true, countSystem: false, countProvider: false },
      "Own rules: counts External failed runs, skips System and Provider failed runs.",
    ],
    [{ countProvider: false }, "Own rules: skips Provider failed runs."],
    [
      { countExternal: true, countSystem: true, countProvider: true },
      "Own rules: counts External, System and Provider failed runs.",
    ],
  ])("sums up the kinds %o in one clause each way", (kinds, text) => {
    act(() =>
      root.render(<CustomWorkflowsList workflows={[workflow(kinds)]} />)
    );
    expect(container.textContent).toContain(text);
  });
});
