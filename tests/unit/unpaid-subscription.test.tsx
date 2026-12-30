// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isOwner: true,
  unpaid: true,
  cancel: vi.fn(),
  refetch: vi.fn(),
  success: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("sonner", () => ({
  toast: { success: mocks.success, error: vi.fn() },
}));
vi.mock("@/components/billing/pricing-table/utils", () => ({
  cancelSubscription: mocks.cancel,
}));
vi.mock("@/components/billing/billing-details", () => ({
  BillingDetails: () => null,
}));
vi.mock("@/components/billing/billing-history", () => ({
  BillingHistory: () => null,
}));
vi.mock("@/components/billing/payg-section", () => ({
  PaygSection: () => null,
}));
vi.mock("@/components/settings/hub/settings-context", () => ({
  useSettingsContext: () => ({
    organizationId: "org-1",
    isOwner: mocks.isOwner,
  }),
}));
vi.mock("@/components/settings/hub/hooks/use-billing-summary", () => ({
  useBillingSummary: () => ({
    loading: false,
    refetch: mocks.refetch,
    summary: {
      plan: "free",
      executionsUsed: 0,
      executionLimit: 1,
      gasTotalCents: 0,
      hasUnpaidSubscription: mocks.unpaid,
    },
  }),
}));

import { BillingSection } from "@/components/settings/hub/billing-section";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const button = (): HTMLButtonElement | undefined =>
  [...container.querySelectorAll("button")].find(
    ({ textContent }) => textContent === "End unpaid subscription"
  );
const show = (): void => act(() => root.render(<BillingSection />));

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(mocks, { isOwner: true, unpaid: true });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it.each([
  [null, "The unpaid subscription was ended."],
  ["2027-01-31T00:00:00.000Z", "The subscription ends on January 31, 2027."],
])("the Owner ends it on the Billing page: %s", async (periodEnd, message) => {
  mocks.cancel.mockResolvedValue({ success: true, periodEnd });
  show();
  await act(async () => button()?.click());
  expect(mocks.success).toHaveBeenCalledWith(message);
  expect(mocks.refetch).toHaveBeenCalledOnce();
});

it.each([{ isOwner: false }, { unpaid: false }])(
  "is not offered with %o",
  (change) => {
    Object.assign(mocks, change);
    show();
    expect(button()).toBeUndefined();
  }
);
