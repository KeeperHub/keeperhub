// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { overlay } = vi.hoisted(() => ({
  overlay: {
    closeAll: () => undefined,
    open: () => undefined,
    pop: () => undefined,
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/overlays/overlay-provider", () => ({
  useOverlay: () => overlay,
}));
vi.mock("@/components/overlays/settings-overlay", () => ({
  SettingsOverlay: () => null,
}));
vi.mock("@/components/overlays/overlay", () => ({
  Overlay: ({
    actions = [],
    children,
  }: {
    actions?: { label: string; onClick: () => void }[];
    children: ReactNode;
  }) => (
    <div>
      {children}
      {actions.map(({ label, onClick }) => (
        <button key={label} onClick={onClick} type="button">
          {label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("@/components/auth/dual-factor-steps", () => ({
  DualFactorSteps: ({
    context,
    dual,
    onSubmit,
  }: {
    context: ReactNode;
    dual: Record<string, (code: string) => void>;
    onSubmit: () => void;
  }) => (
    <div>
      {context}
      <button
        onClick={() => {
          dual.setTotpCode("111111");
          dual.setEmailOtp("222222");
        }}
        type="button"
      >
        Enter codes
      </button>
      <button onClick={onSubmit} type="button">
        Confirm
      </button>
    </div>
  ),
}));
vi.mock("@/components/address-book/save-address-bookmark", () => ({
  SaveAddressBookmark: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/hooks/use-organization", () => ({
  useActiveMember: () => ({ role: "owner", isLoading: false }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { email: "a@b.c", twoFactorEnabled: true } },
  }),
}));

import {
  WithdrawModal,
  type WithdrawSource,
} from "@/components/overlays/withdraw-modal";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TO = `0x${"33".repeat(20)}`;
let container: HTMLDivElement;
let root: Root;
let sent: { url: string; body: Record<string, unknown> }[];

function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
async function press(label: string): Promise<void> {
  await act(async () => {
    [...container.querySelectorAll("button")]
      .find(({ textContent }) => textContent === label)
      ?.click();
  });
}
async function open(
  chainId: number,
  source: WithdrawSource = { kind: "turnkey" }
): Promise<{ amount: HTMLInputElement }> {
  const asset = {
    type: "token",
    chainId,
    chainName: "Chain",
    symbol: "USDC",
    balance: "10.5",
    tokenAddress: `0x${"44".repeat(20)}`,
  };
  await act(async () => {
    root.render(
      <WithdrawModal
        assets={[asset as never]}
        overlayId="o"
        source={source}
        walletAddress={`0x${"11".repeat(20)}`}
      />
    );
  });
  const [amount, recipient] = container.querySelectorAll("input");
  await act(async () => type(recipient, TO));
  return { amount };
}
const lastTo = (part: string) =>
  sent.filter(({ url }) => url.endsWith(part)).at(-1)?.body;

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  vi.stubGlobal("fetch", async (url: string, init?: { body: string }) => {
    sent.push({ url, body: JSON.parse(init?.body ?? "{}") });
    return new Response(
      JSON.stringify({
        gasCostWei: "1",
        gasCostEth: "0.1",
        nativeSymbol: "ETH",
        error: "x",
        code: "factors_required",
      }),
      { status: url.endsWith("estimate-gas") ? 200 : 401 }
    );
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("lets the server work out the amount of a token after Max", async () => {
  await open(4217);
  await press("Max");
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(lastTo("estimate-gas")).toMatchObject({ fromMax: true });
  expect(container.textContent).toContain(
    "The network fee is taken out of this amount."
  );
  await press("Withdraw");
  expect(container.textContent).toContain("all your USDC (about 10.5)");
  // The request that really sends it.
  await press("Enter codes");
  await press("Confirm");
  expect(lastTo("withdraw")).toMatchObject({
    fromMax: true,
    code: "111111",
    emailOtp: "222222",
  });
  expect(lastTo("withdraw")).not.toHaveProperty("amount");
});

it("sends a typed amount, also after Max", async () => {
  const { amount } = await open(1);
  await press("Max");
  await act(async () => type(amount, "3"));
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(lastTo("estimate-gas")).toMatchObject({ amount: "3", fromMax: false });
  await press("Withdraw");
  await press("Enter codes");
  await press("Confirm");
  expect(lastTo("withdraw")).toMatchObject({ amount: "3", fromMax: false });
});

it("empties a Safe after Max and says nothing about its fee", async () => {
  await open(4217, { kind: "safe", safeId: "s", safeAddress: TO });
  await press("Max");
  expect(container.textContent).not.toContain("The network fee is taken out");
  await press("Withdraw");
  await press("Enter codes");
  await press("Confirm");
  expect(lastTo("withdraw")).toMatchObject({ fromMax: true, safeId: "s" });
});
