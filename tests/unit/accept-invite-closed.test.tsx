// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  acceptInvitation: vi.fn(),
  acceptWalletInvite: vi.fn(),
  signUp: vi.fn(),
  signIn: vi.fn(),
  push: vi.fn(),
  email: "joiner@example.com",
  signedIn: true,
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ inviteId: "inv_1" }),
  useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@marsidev/react-turnstile", () => ({ Turnstile: () => null }));
vi.mock("@/components/auth/provider", () => ({
  useAuthPrompt: () => ({ open: vi.fn() }),
}));
vi.mock("@/lib/refetch-organizations", () => ({
  refetchOrganizations: vi.fn(),
}));
vi.mock("@/lib/refetch-sidebar", () => ({ refetchSidebar: vi.fn() }));
vi.mock("@/lib/wallet/invite-accept-client", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/wallet/invite-accept-client")
  >()),
  acceptWalletInvite: mocks.acceptWalletInvite,
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    organization: { acceptInvitation: mocks.acceptInvitation },
    getSession: vi.fn(),
  },
  signIn: { email: mocks.signIn },
  signOut: vi.fn(),
  signUp: { email: mocks.signUp },
  useSession: () => ({
    data: mocks.signedIn
      ? { user: { email: mocks.email, name: "Joiner" } }
      : null,
    isPending: false,
  }),
}));

import AcceptInvitePage from "@/app/accept-invite/[inviteId]/page";
import { WalletInviteRefused } from "@/lib/wallet/invite-accept-client";

const WALLET_EMAIL = "0xabc@wallet.keeperhub.com";

const NO_OWNER =
  "This invitation can no longer be accepted: the organization has no active Owner. Contact the organization; it needs an active Owner before anyone can join.";

let container: HTMLDivElement;
let root: Root;

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

function button(name: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  );
}

async function render(): Promise<void> {
  await act(async () => {
    root.render(<AcceptInvitePage />);
    await flush();
  });
}

async function acceptOnce(label = "Accept Invitation"): Promise<void> {
  await render();
  await act(async () => {
    button(label)?.click();
    await flush();
  });
}

// Sets a React-controlled input's value as typing would.
function type(input: HTMLInputElement | null, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  setter?.call(input, value);
  input?.dispatchEvent(new Event("input", { bubbles: true }));
}

async function submit(label: string): Promise<void> {
  await act(async () => {
    button(label)?.click();
    await flush();
    await flush();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.email = "joiner@example.com";
  mocks.signedIn = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        invitation: {
          id: "inv_1",
          email: mocks.email,
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          organizationName: "Acme",
          inviterName: "Owner",
        },
      })
    )
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("accepting an invitation the organization can no longer take", () => {
  it("shows why, with no Accept button to press again", async () => {
    mocks.acceptInvitation.mockResolvedValue({
      error: { code: "NO_ACTIVE_OWNER", message: NO_OWNER, status: 409 },
    });

    await acceptOnce();

    expect(mocks.acceptInvitation).toHaveBeenCalledWith({
      invitationId: "inv_1",
    });
    expect(document.body.textContent).toContain("Invitation Unavailable");
    expect(document.body.textContent).toContain(NO_OWNER);
    expect(button("Accept Invitation")).toBeUndefined();
    // Not a dead end.
    const home = document.body.querySelector<HTMLAnchorElement>('a[href="/"]');
    expect(home?.textContent).toBe("Go to KeeperHub");
  });

  it("reloads when signed in as another account since the page loaded", async () => {
    const reload = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({
      ...window.location,
      reload,
    });
    mocks.acceptInvitation.mockResolvedValue({
      error: {
        code: "YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION",
        message: "You are not the recipient of the invitation",
        status: 403,
      },
    });

    await acceptOnce();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("Invitation Unavailable");
    // No error shown, and the button stays busy until the page reloads.
    expect(document.body.textContent).not.toContain("recipient");
    expect(document.body.textContent).not.toContain("Reloading");
    expect(button("Accept Invitation")).toBeUndefined();
  });

  it("an invitation whose role can no longer be given", async () => {
    mocks.acceptInvitation.mockResolvedValue({
      error: {
        code: "INVALID_INVITATION_ROLE",
        message: "This invitation can no longer be accepted.",
        status: 400,
      },
    });

    await acceptOnce();

    expect(document.body.textContent).toContain("Invitation Unavailable");
    expect(button("Accept Invitation")).toBeUndefined();
  });

  it("keeps the form for other errors, so the person can retry", async () => {
    mocks.acceptInvitation.mockResolvedValue({
      error: { code: "SOMETHING_ELSE", message: "Try again", status: 500 },
    });

    await acceptOnce();

    expect(document.body.textContent).toContain("Try again");
    expect(button("Accept Invitation")).toBeDefined();
  });
});

describe("other ways in end on the same screen", () => {
  it("an invitation cancelled while the page was open", async () => {
    mocks.acceptInvitation.mockResolvedValue({
      error: {
        code: "INVITATION_NOT_FOUND",
        message: "Invitation not found",
        status: 400,
      },
    });

    await acceptOnce();

    expect(document.body.textContent).toContain("Invitation Unavailable");
    expect(document.body.textContent).toContain("no longer open");
    expect(button("Accept Invitation")).toBeUndefined();
  });

  it("a wallet invitation no longer pending", async () => {
    mocks.email = WALLET_EMAIL;
    mocks.acceptWalletInvite.mockRejectedValue(
      new WalletInviteRefused(
        "This invitation is no longer pending.",
        "not_pending"
      )
    );

    await acceptOnce("Sign to join");

    expect(document.body.textContent).toContain("Invitation Unavailable");
    expect(button("Sign to join")).toBeUndefined();
  });

  it("a wallet invitee refused with no_active_owner", async () => {
    mocks.email = WALLET_EMAIL;
    mocks.acceptWalletInvite.mockRejectedValue(
      new WalletInviteRefused(NO_OWNER, "no_active_owner")
    );

    await acceptOnce("Sign to join");

    expect(mocks.acceptWalletInvite).toHaveBeenCalledWith("inv_1");
    expect(document.body.textContent).toContain("Invitation Unavailable");
    expect(document.body.textContent).toContain(NO_OWNER);
    expect(button("Sign to join")).toBeUndefined();
  });

  it.each([
    ["expired", "This invitation has expired.", "Invitation Expired"],
    [
      "invalid_role",
      "This invitation's role cannot be accepted.",
      "Invitation Unavailable",
    ],
    [
      "not_wallet_invite",
      "This invitation is not for a wallet account.",
      "Invitation Unavailable",
    ],
  ])("a wallet invitee refused with %s", async (code, message, title) => {
    mocks.email = WALLET_EMAIL;
    mocks.acceptWalletInvite.mockRejectedValue(
      new WalletInviteRefused(message, code)
    );

    await acceptOnce("Sign to join");

    expect(document.body.textContent).toContain(title);
    expect(document.body.textContent).toContain(message);
    expect(button("Sign to join")).toBeUndefined();
  });

  it.each([
    ["not_found", "Invitation not found"],
    ["not_pending", "This invitation is no longer pending."],
    ["invalid_address", "Invitation address is invalid."],
  ])(
    "a wallet invitee refused with %s reads as no longer open",
    async (code, message) => {
      mocks.email = WALLET_EMAIL;
      mocks.acceptWalletInvite.mockRejectedValue(
        new WalletInviteRefused(message, code)
      );

      await acceptOnce("Sign to join");

      expect(document.body.textContent).toContain("Invitation Unavailable");
      expect(document.body.textContent).toContain("no longer open");
      expect(document.body.textContent).not.toContain(message);
      expect(button("Sign to join")).toBeUndefined();
    }
  );

  it.each(["wrong_account", "wallet_signin_required"])(
    "reloads on %s, to show the card for the current session",
    async (code) => {
      const reload = vi.fn();
      vi.spyOn(window, "location", "get").mockReturnValue({
        ...window.location,
        reload,
      });
      mocks.email = WALLET_EMAIL;
      mocks.acceptWalletInvite.mockRejectedValue(
        new WalletInviteRefused("Sign in again.", code)
      );

      await acceptOnce("Sign to join");

      expect(reload).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).not.toContain("Invitation Unavailable");
    }
  );

  it("keeps the wallet button for a refusal a retry can get past", async () => {
    mocks.email = WALLET_EMAIL;
    mocks.acceptWalletInvite.mockRejectedValue(
      new WalletInviteRefused("Signature request was rejected.", undefined)
    );

    await acceptOnce("Sign to join");

    expect(document.body.textContent).not.toContain("Invitation Unavailable");
    expect(button("Sign to join")).toBeDefined();
  });

  it("a new account refused after its email code", async () => {
    mocks.signedIn = false;
    mocks.signUp.mockResolvedValue({ data: {} });
    mocks.signIn.mockResolvedValue({ data: {} });
    mocks.acceptInvitation.mockResolvedValue({
      error: { code: "NO_ACTIVE_OWNER", message: NO_OWNER, status: 409 },
    });
    await render();

    act(() =>
      type(
        document.querySelector<HTMLInputElement>("#password"),
        "longpassword"
      )
    );
    await submit("Create Account & Join");
    act(() => type(document.querySelector<HTMLInputElement>("#otp"), "123456"));
    const verify = [...document.body.querySelectorAll("button")].find(
      (b) => b.getAttribute("type") === "submit"
    );
    await act(async () => {
      verify?.click();
      await flush();
      await flush();
    });

    const verification = vi
      .mocked(fetch)
      .mock.calls.find(([url]) => url === "/api/auth/verify-signup-email");
    expect(JSON.parse(String(verification?.[1]?.body))).toEqual({
      email: "joiner@example.com",
      otp: "123456",
      password: "longpassword",
    });
    expect(mocks.acceptInvitation).toHaveBeenCalledWith({
      invitationId: "inv_1",
    });
    expect(document.body.textContent).toContain("Invitation Unavailable");
    expect(document.querySelector("#otp")).toBeNull();
  });

  it("a new account signed in elsewhere reloads quietly after its email code", async () => {
    mocks.signedIn = false;
    mocks.signUp.mockResolvedValue({ data: {} });
    mocks.signIn.mockResolvedValue({ data: {} });
    const reload = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({
      ...window.location,
      reload,
    });
    mocks.acceptInvitation.mockResolvedValue({
      error: {
        code: "YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION",
        message: "You are not the recipient of the invitation",
        status: 403,
      },
    });
    await render();

    act(() =>
      type(
        document.querySelector<HTMLInputElement>("#password"),
        "longpassword"
      )
    );
    await submit("Create Account & Join");
    act(() => type(document.querySelector<HTMLInputElement>("#otp"), "123456"));
    const verify = [...document.body.querySelectorAll("button")].find(
      (b) => b.getAttribute("type") === "submit"
    );
    await act(async () => {
      verify?.click();
      await flush();
      await flush();
    });

    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("recipient");
    expect(document.body.textContent).not.toContain("Reloading");
    // The form stays, its button busy, until the page reloads.
    expect(document.querySelector("#otp")).not.toBeNull();
    expect(button("Verify & Join")).toBeUndefined();
  });
});
