// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { ConfirmPlanChangeDialog } from "@/components/billing/confirm-plan-change-dialog";
import { PricingTable } from "@/components/billing/pricing-table";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function show(node: React.ReactElement): Promise<string> {
  await act(async () => {
    root.render(node);
    await Promise.resolve();
  });
  return document.body.textContent ?? "";
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // Price and proration previews fail quietly; neither is under test.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 503 }))
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("EVM wallets in billing", () => {
  it("adds the EVM wallets row only when the cap is above one", async () => {
    const offered = await show(
      <PricingTable currentPlan="business" evmWallets={{ cap: 5, count: 1 }} />
    );
    // Once on the Enterprise card and once as the comparison row.
    expect(offered.split("EVM wallets").length - 1).toBe(2);
    expect(offered).toContain("Up to 5");

    const single = await show(
      <PricingTable currentPlan="business" evmWallets={{ cap: 1, count: 1 }} />
    );
    expect(single).not.toContain("EVM wallets");
  });

  it("warns in the plan change dialog when leaving Enterprise with extra wallets", async () => {
    const text = await show(
      <ConfirmPlanChangeDialog
        currentExecutions={1_000_000}
        currentPlanName="enterprise"
        evmWallets={{ cap: 5, count: 3 }}
        interval="monthly"
        newExecutions={25_000}
        newPlanName="pro"
        newTier="25k"
        onConfirm={async () => undefined}
        onOpenChange={() => undefined}
        open
        planName="Pro"
        price={49}
        tierLabel="25k"
      />
    );
    expect(text).toContain(
      "You have 3 EVM wallets. They stay, but you cannot add more on the Pro plan."
    );
  });
});
