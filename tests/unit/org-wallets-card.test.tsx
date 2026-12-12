// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADD_WALLET_STATE } from "@/lib/org-wallets/constants";
import type { AddWalletStatus } from "@/lib/org-wallets/types";
import type { OrgWalletRow } from "@/lib/wallet/types";

type HookState = {
  wallets: OrgWalletRow[];
  addWallet: AddWalletStatus | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
};

const hook = vi.hoisted(() => ({ state: null as unknown as HookState }));
const api = vi.hoisted(() => ({ renameOrgWallet: vi.fn() }));
const toastError = vi.hoisted(() => vi.fn());

vi.mock("@/lib/wallet/use-org-evm-wallets", () => ({
  useOrgEvmWallets: (): HookState => hook.state,
}));
vi.mock("@/lib/wallet/wallet-api", () => api);
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: toastError, info: vi.fn() },
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string;
    children: React.ReactNode;
  }) => <a href={href}>{children}</a>,
}));
vi.mock("@/components/settings/hub/wallets/account-address", () => ({
  AccountAddress: ({ address }: { address: string }) => <span>{address}</span>,
}));
vi.mock("@/components/settings/hub/wallets/add-wallet-dialog", () => ({
  AddWalletDialog: (): null => null,
}));

import { OrgWalletsCard } from "@/components/settings/hub/wallets/org-wallets-card";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const reload = vi.fn(async (): Promise<void> => undefined);

function wallet(
  label: string,
  isPrimary: boolean,
  extra: Partial<OrgWalletRow> = {}
): OrgWalletRow {
  return {
    id: `w_${label}`,
    label,
    address: `0x${label}`,
    isPrimary,
    canSend: isPrimary,
    emailMasked: "o***@example.com",
    email: null,
    createdAt: new Date(0).toISOString(),
    ...extra,
  } as OrgWalletRow;
}

const PRIMARY = wallet("Primary", true);
const OPS = wallet("Ops", false);

function status(
  state: AddWalletStatus["state"],
  reason: string | null = null
): AddWalletStatus {
  return { state, cap: 5, count: 2, reason };
}

function render(state: Partial<HookState>, isOwner = true): string {
  hook.state = {
    wallets: [PRIMARY, OPS],
    addWallet: status(ADD_WALLET_STATE.AVAILABLE),
    loading: false,
    error: null,
    reload,
    ...state,
  };
  act(() =>
    root.render(
      <OrgWalletsCard
        isOwner={isOwner}
        organizationId="org_1"
        organizationName="Acme"
      />
    )
  );
  return container.textContent ?? "";
}

function buttonNamed(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (b) =>
      b.textContent?.trim() === name || b.getAttribute("aria-label") === name
  );
  if (!found) {
    throw new Error(`no ${name} button`);
  }
  return found;
}

function addButton(): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith("Add wallet")
  );
  if (!found) {
    throw new Error("no Add wallet button");
  }
  return found;
}

function renameInput(): HTMLInputElement | null {
  return container.querySelector('input[aria-label^="New label"]');
}

function type(input: HTMLInputElement, value: string): void {
  const set = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  reload.mockClear();
  api.renameOrgWallet.mockReset();
  toastError.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("OrgWalletsCard", () => {
  it("shows the count on Add wallet, with a full label for screen readers", () => {
    render({});
    const add = addButton();
    expect(add.getAttribute("aria-disabled")).toBe("false");
    expect(add.querySelector(".sr-only")?.textContent).toContain(
      "2 of 5 wallets used"
    );
  });

  it("tells a member who is not an owner that only owners add wallets", () => {
    expect(render({}, false)).toContain(
      "Only an owner of the organization can add wallets."
    );
  });

  it("shows an owner-only reason to owners and a plain line to others", () => {
    const reason = "Set up the primary wallet first.";
    const unavailable = status(ADD_WALLET_STATE.UNAVAILABLE, reason);
    expect(render({ addWallet: unavailable })).toContain(reason);
    const member = render({ addWallet: unavailable }, false);
    expect(member).not.toContain(reason);
    expect(member).toContain("Adding a wallet is not available right now.");
  });

  it.each([ADD_WALLET_STATE.AT_CAP, ADD_WALLET_STATE.NOT_ENTERPRISE])(
    "shows the server's reason for %s",
    (state) => {
      const reason = `server words for ${state}`;
      const text = render({
        addWallet: status(state, reason),
        wallets: [PRIMARY],
      });
      expect(text).toContain(reason);
      expect(addButton().getAttribute("aria-disabled")).toBe("true");
      // Screen readers hear why, from the text shown in the card.
      const describedBy = addButton().getAttribute("aria-describedby") ?? "";
      expect(document.getElementById(describedBy)?.textContent).toContain(
        reason
      );
    }
  );

  it("tags only wallets that cannot send", () => {
    const text = render({});
    expect(text.split("Cannot send yet").length - 1).toBe(1);
    const opsRow = [...container.querySelectorAll("li")].find((li) =>
      li.textContent?.includes("0xOps")
    );
    expect(opsRow?.textContent).toContain("Cannot send yet");
    // The tag follows canSend, not isPrimary.
    const ready = render({ wallets: [PRIMARY, { ...OPS, canSend: true }] });
    expect(ready).not.toContain("Cannot send yet");
  });

  it("offers Try again when the wallets cannot be loaded", () => {
    const text = render({
      addWallet: null,
      wallets: [],
      error: "Wallets could not be loaded.",
    });
    expect(text).toContain("Wallets could not be loaded.");
    act(() => buttonNamed("Try again").click());
    expect(reload).toHaveBeenCalledOnce();
  });

  it("explains the downgrade when a non-Enterprise org keeps added wallets", () => {
    const text = render({
      addWallet: status(ADD_WALLET_STATE.NOT_ENTERPRISE, "not on Enterprise"),
    });
    expect(text).toContain("Your organization has 2 EVM wallets.");
    const describedBy = addButton().getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toContain(
      "Your organization has 2 EVM wallets."
    );
    expect(container.querySelector('a[href="/settings/org_1/plans"]')).not.toBe(
      null
    );
  });

  it("cancels a rename with Esc, returns focus to the pencil and resets the draft", () => {
    render({});
    act(() => buttonNamed("Rename Ops").click());
    const input = renameInput();
    if (!input) {
      throw new Error("no rename input");
    }
    type(input, "Changed");
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
    expect(renameInput()).toBeNull();
    expect(document.activeElement).toBe(buttonNamed("Rename Ops"));
    act(() => buttonNamed("Rename Ops").click());
    expect(renameInput()?.value).toBe("Ops");
  });

  it("shows a refused rename next to the field, not in a toast", async () => {
    api.renameOrgWallet.mockResolvedValue({
      ok: false,
      error: { status: 409, code: "label_taken", message: "Label taken." },
    });
    render({});
    act(() => buttonNamed("Rename Ops").click());
    const input = renameInput();
    if (!input) {
      throw new Error("no rename input");
    }
    type(input, "Treasury");
    await act(async () => {
      buttonNamed("Save").click();
      await Promise.resolve();
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Label taken.");
    expect(renameInput()?.getAttribute("aria-invalid")).toBe("true");
    expect(renameInput()?.getAttribute("aria-describedby")).toBe(alert?.id);
    expect(toastError).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });
});
