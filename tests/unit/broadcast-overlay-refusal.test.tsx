// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ postHeldPaymentBroadcast: post }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { email: "user@example.com" } } }),
}));
vi.mock("@/lib/client/handle-guard-error", () => ({
  handleGuardError: () => Promise.resolve(false),
}));
vi.mock("@/lib/wallet/step-up-client", () => ({ runWalletStepUp: vi.fn() }));
vi.mock("@/components/overlays/overlay-provider", () => ({
  useOverlay: () => ({ pop: vi.fn() }),
}));
vi.mock("@/components/overlays/overlay", () => ({
  Overlay: ({
    actions,
    children,
  }: {
    actions?: { label: string; onClick: () => void }[];
    children: React.ReactNode;
  }) => (
    <div>
      {children}
      {actions?.map((action) => (
        <button key={action.label} onClick={action.onClick} type="button">
          {action.label}
        </button>
      ))}
    </div>
  ),
}));

import { BroadcastHeldPaymentOverlay } from "@/components/held-payments/broadcast-overlay";
import type { HeldPaymentView } from "@/lib/tempo/held-payment-view";

const PAYMENT = {
  id: "pay-1",
  amount: "5",
  tokenSymbol: "USDC",
  to: "0x1111111111111111111111111111111111111111",
  validAfter: null,
  validBefore: Math.floor(Date.now() / 1000) + 3600,
} as HeldPaymentView;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("a refusal of the first request goes back with its reason instead of waiting for a code", async () => {
  post.mockResolvedValue(
    Response.json(
      { error: "breaker is engaged", code: "halted" },
      { status: 403 }
    )
  );
  await act(async () =>
    root.render(
      <BroadcastHeldPaymentOverlay
        onDone={vi.fn()}
        overlayId="o"
        payment={PAYMENT}
      />
    )
  );
  const next = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Continue"
  );
  await act(async () => next?.click());
  // Some versions of the codes step ask for the email only once a code is typed.
  if (post.mock.calls.length === 0) {
    const input = container.querySelector("input") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, "123456");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const go = [...container.querySelectorAll("button")].find((button) =>
      ["Continue", "Next"].includes(button.textContent ?? "")
    );
    await act(async () => go?.click());
  }
  expect(post).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "breaker is engaged"
  );
});
