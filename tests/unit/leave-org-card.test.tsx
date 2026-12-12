// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  leave: vi.fn(),
  remove: vi.fn(),
  fetchOrgWallets: vi.fn(),
}));

vi.mock("@/lib/wallet/wallet-api", () => ({
  fetchOrgWallets: mocks.fetchOrgWallets,
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/components/settings/hub/hooks/use-leave-org", () => ({
  useLeaveOrg: () => ({
    working: false,
    leave: mocks.leave,
    remove: mocks.remove,
  }),
}));

import { LeaveOrgCard } from "@/components/settings/hub/organization/leave-org-card";

let container: HTMLDivElement;
let root: Root;

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function render(isOwner: boolean, organizationId: string | null = "org-1") {
  act(() =>
    root.render(
      <LeaveOrgCard
        isOwner={isOwner}
        organizationId={organizationId}
        organizationName="Acme"
      />
    )
  );
}

function buttonNamed(
  name: string,
  scope: ParentNode = container
): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  );
}

const transferLink = (): HTMLAnchorElement | null =>
  container.querySelector('[data-testid="leave-org-transfer-link"]');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.leave.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("LeaveOrgCard", () => {
  it("tells the owner why they cannot leave and points to the Users page", () => {
    render(true);
    expect(container.textContent).toContain(
      "You are the Owner, so you cannot leave. If there is no Admin yet, make someone an Admin or invite one. Transfer ownership to an Admin (they accept by email), then leave. Or delete the organization (withdraw its funds first)."
    );
    const link = transferLink();
    expect(link?.getAttribute("href")).toBe(
      "/settings/org-1/users?highlight=members"
    );
    expect(link?.textContent).toContain("Transfer ownership");
    // No way to leave, and no successor picker.
    expect(buttonNamed("Leave")).toBeUndefined();
    expect(container.querySelector('[role="combobox"]')).toBeNull();
    expect(container.textContent).not.toContain("new owner");
    // Deleting stays the owner's.
    expect(buttonNamed("Delete")).toBeDefined();
  });

  it("holds the owner's transfer button until the organization is known", () => {
    render(true, null);
    expect(transferLink()).toBeNull();
    expect(buttonNamed("Transfer ownership")?.disabled).toBe(true);
  });

  it("lets anyone else leave, with no body, and offers no transfer or delete", async () => {
    render(false);
    expect(transferLink()).toBeNull();
    expect(buttonNamed("Delete")).toBeUndefined();

    act(() => buttonNamed("Leave")?.click());
    const dialog = document.body.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("Leave Acme?");
    expect(dialog?.querySelector('[role="combobox"]')).toBeNull();

    await act(async () => {
      buttonNamed("Leave", dialog as ParentNode)?.click();
      await Promise.resolve();
    });
    expect(mocks.leave).toHaveBeenCalledOnce();
    expect(mocks.leave).toHaveBeenCalledWith();
  });

  describe("deleting an organization with added wallets", () => {
    const walletList = (labels: string[]) => ({
      ok: true,
      data: {
        wallets: [
          { id: "w_p", label: "Primary", isPrimary: true },
          ...labels.map((label) => ({
            id: `w_${label}`,
            label,
            isPrimary: false,
          })),
        ],
        addWallet: null,
      },
    });

    function deleteDialog(): Element | null {
      return document.body.querySelector('[role="alertdialog"]');
    }

    // Mounted from the start, so the result is announced when it lands.
    function warningStatus(): Element | null | undefined {
      return deleteDialog()?.querySelector('[role="status"]');
    }

    function confirmDeleteButton(): HTMLButtonElement | undefined {
      return buttonNamed("Delete", deleteDialog() as ParentNode);
    }

    async function openDelete(): Promise<void> {
      render(true);
      await act(async () => {
        buttonNamed("Delete")?.click();
        await Promise.resolve();
      });
    }

    it("keeps Delete off until the check is done, then names the added wallets", async () => {
      let answer: (value: unknown) => void = () => undefined;
      mocks.fetchOrgWallets.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        })
      );
      await openDelete();
      expect(mocks.fetchOrgWallets).toHaveBeenCalledWith("org-1");
      expect(confirmDeleteButton()?.disabled).toBe(true);
      const status = warningStatus();
      expect(status?.getAttribute("aria-live")).toBe("polite");
      await act(async () => {
        answer(walletList(["Ops", "Treasury"]));
        await Promise.resolve();
      });
      expect(confirmDeleteButton()?.disabled).toBe(false);
      // The same live region now holds the warning.
      expect(warningStatus()).toBe(status);
      expect(status?.textContent).toContain(
        "Added wallets (Ops, Treasury) are removed from KeeperHub"
      );
    });

    it("says nothing about added wallets when there are none", async () => {
      mocks.fetchOrgWallets.mockResolvedValue(walletList([]));
      await openDelete();
      expect(deleteDialog()?.textContent).not.toContain("Added wallets");
      expect(deleteDialog()?.textContent).not.toContain("added wallets");
      expect(confirmDeleteButton()?.disabled).toBe(false);
    });

    it("says the check failed and what is at stake when the wallets cannot be loaded", async () => {
      mocks.fetchOrgWallets.mockResolvedValue({
        ok: false,
        error: { status: 500, code: null, message: "down" },
      });
      await openDelete();
      expect(warningStatus()?.textContent).toContain(
        "Could not check for added wallets. Any added wallet is removed with the organization"
      );
      // Settings already shows this organization.
      expect(warningStatus()?.textContent).toContain(
        "Open Settings > Wallets to check."
      );
      expect(confirmDeleteButton()?.disabled).toBe(false);
    });

    it("gives up on a check that hangs, so Delete is not held off", async () => {
      vi.useFakeTimers();
      try {
        mocks.fetchOrgWallets.mockReturnValue(new Promise(() => undefined));
        await openDelete();
        expect(confirmDeleteButton()?.disabled).toBe(true);
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await Promise.resolve();
        });
        expect(confirmDeleteButton()?.disabled).toBe(false);
        expect(warningStatus()?.textContent).toContain(
          "Could not check for added wallets."
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
