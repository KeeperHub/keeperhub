// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  invalidateFeatureSnapshot,
  useFeatureLock,
} from "@/hooks/use-features";
import { LOW_LATENCY_START_FEATURE_ID } from "@/lib/workflow/execution-priority";

let seen: ReturnType<typeof useFeatureLock>;
let root: Root;

function Reader(): null {
  seen = useFeatureLock(LOW_LATENCY_START_FEATURE_ID);
  return null;
}

async function read(answer: () => Promise<Response>): Promise<void> {
  vi.stubGlobal("fetch", vi.fn(answer));
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(<Reader />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const features = (billingEnabled: boolean, enabledFeatureIds: string[]) => () =>
  Promise.resolve(
    Response.json({
      billingEnabled,
      enabledFeatureIds,
      features: [{ id: LOW_LATENCY_START_FEATURE_ID, requiredPlan: "pro" }],
    })
  );

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root.unmount());
  invalidateFeatureSnapshot();
  vi.unstubAllGlobals();
});

describe("useFeatureLock", () => {
  it("locks what the plan lacks", async () => {
    await read(features(true, []));
    expect(seen).toMatchObject({
      isPlanKnown: true,
      hasBilling: true,
      locked: true,
      feature: { requiredPlan: "pro" },
    });
  });

  it("does not lock what the plan has", async () => {
    await read(features(true, [LOW_LATENCY_START_FEATURE_ID]));
    expect(seen).toMatchObject({ isPlanKnown: true, locked: false });
  });

  it("locks nothing without billing", async () => {
    await read(features(false, []));
    expect(seen).toMatchObject({
      isPlanKnown: true,
      hasBilling: false,
      locked: false,
    });
  });

  it.each([
    ["while loading", () => new Promise<Response>(() => undefined)],
    ["after a failed request", () => Promise.reject(new Error("offline"))],
  ])("knows no plan and locks nothing %s", async (_when, answer) => {
    await read(answer);
    expect(seen).toMatchObject({
      isPlanKnown: false,
      hasBilling: false,
      locked: false,
    });
  });
});
