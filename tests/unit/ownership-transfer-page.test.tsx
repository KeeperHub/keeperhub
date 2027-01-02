// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  getOwnershipLink,
  acceptOwnershipLink,
  declineOwnershipLink,
  signStepUpChallenge,
  signOut,
  openAuthPrompt,
  refetchOrganizations,
  session,
} = vi.hoisted(() => ({
  getOwnershipLink: vi.fn(),
  acceptOwnershipLink: vi.fn(),
  declineOwnershipLink: vi.fn(),
  signStepUpChallenge: vi.fn(),
  signOut: vi.fn(),
  openAuthPrompt: vi.fn(),
  refetchOrganizations: vi.fn(),
  session: {
    isPending: false,
    id: "u_sam" as string | undefined,
    email: "sam@example.com",
    twoFactorEnabled: true as boolean | undefined,
  },
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: "tok_1" }),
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
vi.mock("@/lib/api-client", () => ({
  getOwnershipLink,
  acceptOwnershipLink,
  declineOwnershipLink,
}));
vi.mock("@/lib/wallet/step-up-client", () => ({ signStepUpChallenge }));
vi.mock("@/lib/refetch-organizations", () => ({ refetchOrganizations }));
vi.mock("@/components/auth/provider", () => ({
  useAuthPrompt: () => ({ openAuthPrompt }),
}));
vi.mock("@/lib/auth-client", () => ({
  signOut,
  useSession: () => ({
    isPending: session.isPending,
    data: session.id
      ? {
          user: {
            id: session.id,
            email: session.email,
            twoFactorEnabled: session.twoFactorEnabled,
          },
        }
      : null,
  }),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
// The real field is contentEditable, which jsdom does not type into.
vi.mock("@/components/auth/email-otp-field", () => ({
  EmailOtpField: ({
    id,
    onChange,
  }: {
    id: string;
    onChange: (v: string) => void;
  }) => <input id={id} onChange={(e) => onChange(e.target.value)} />,
}));
// The shared code steps, reduced to two fields and a labelled submit.
vi.mock("@/components/auth/dual-factor-steps", () => ({
  DualFactorSteps: ({
    dual,
    onBack,
    onSubmit,
    submitLabel,
  }: {
    dual: {
      setTotpCode: (v: string) => void;
      setEmailOtp: (v: string) => void;
    };
    onBack: () => void;
    onSubmit: () => Promise<void>;
    submitLabel: string;
  }) => (
    <div data-testid="codes">
      <input
        id="email-code"
        onChange={(e) => dual.setEmailOtp(e.target.value)}
      />
      <input
        id="totp-code"
        onChange={(e) => dual.setTotpCode(e.target.value)}
      />
      <button onClick={() => onSubmit()} type="button">
        {submitLabel}
      </button>
      <button onClick={onBack} type="button">
        Back
      </button>
    </div>
  ),
}));

import OwnershipTransferPage from "@/app/ownership-transfer/[token]/page";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WALLET_EMAIL = `0x${"ab".repeat(20)}@wallet.keeperhub.com`;
const UNCONFIRMED =
  "We could not confirm the transfer. Check your role in the organization's settings before trying again.";
// Noon UTC, so the shown day is the same in any nearby time zone.
const REQUEST = {
  organizationId: "org_1",
  organizationName: "Acme Ops",
  fromName: "Alex Rivera",
  expiresAt: "2026-12-10T12:00:00.000Z",
};

let container: HTMLDivElement;
let root: Root;

function answer(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

async function render(): Promise<void> {
  await act(async () => {
    root.render(<OwnershipTransferPage />);
    await settle();
  });
}

function text(): string {
  return container.textContent ?? "";
}

function heading(): string {
  return container.querySelector("h1")?.textContent ?? "";
}

function buttonNamed(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label
  );
  if (!found) {
    throw new Error(`no ${label} button`);
  }
  return found;
}

function hasButton(label: string): boolean {
  return [...container.querySelectorAll("button")].some(
    (b) => b.textContent?.trim() === label
  );
}

async function click(label: string): Promise<void> {
  await act(async () => {
    buttonNamed(label).click();
    await settle();
  });
}

function field(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement;
}

function type(value: string, input: HTMLInputElement): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function alertText(): string | undefined {
  return container.querySelector('[role="alert"]')?.textContent ?? undefined;
}

async function openRequest(): Promise<void> {
  getOwnershipLink.mockResolvedValue(answer(200, REQUEST));
  await render();
}

beforeEach(() => {
  vi.clearAllMocks();
  session.isPending = false;
  session.id = "u_sam";
  session.email = "sam@example.com";
  session.twoFactorEnabled = true;
  // Never settles, so the page does not try to reload jsdom.
  signOut.mockReturnValue(new Promise(() => undefined));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ownership transfer page views", () => {
  it("shows a spinner while the session loads", async () => {
    session.isPending = true;
    session.id = undefined;

    await render();

    expect(container.querySelector('[aria-label="Loading"]')).not.toBeNull();
    expect(getOwnershipLink).not.toHaveBeenCalled();
  });

  it("shows a spinner while the request loads", async () => {
    getOwnershipLink.mockReturnValue(new Promise(() => undefined));

    await render();

    expect(getOwnershipLink).toHaveBeenCalledWith("tok_1");
    expect(container.querySelector('[aria-label="Loading"]')).not.toBeNull();
    expect(container.querySelector("h1")).toBeNull();
  });

  it("asks a signed-out visitor to sign in and come back to the link", async () => {
    session.id = undefined;

    await render();

    expect(heading()).toBe("Sign in to review this request");
    expect(getOwnershipLink).not.toHaveBeenCalled();
    await click("Sign in");
    expect(openAuthPrompt).toHaveBeenCalledWith({
      action: "ownership-transfer",
      redirectTo: "/ownership-transfer/tok_1",
    });
  });

  it("shows the request with what changes, and Decline and Accept", async () => {
    await openRequest();

    expect(heading()).toBe("Become the Owner of Acme Ops?");
    expect(text()).toContain(
      "Alex Rivera asked you to take it over. When you accept, they become an Admin."
    );
    const bullets = [...container.querySelectorAll("li")].map(
      (li) => li.textContent
    );
    expect(bullets).toHaveLength(4);
    expect(bullets[0]).toBe(
      "You become the Owner: you can withdraw funds, export the wallet key, release held payments, manage billing and plans, require two-factor for all members and export the audit trail."
    );
    expect(bullets[1]).toBe(
      "As an Admin, they can still run workflows and use API keys that send from the wallet, and can change its spending limits and Safe policies. Change their role under Settings > Organization > Users if that should stop."
    );
    expect(bullets[3]).toBe(
      "After you accept, only you can make someone else the Owner, and you cannot leave the organization until you do."
    );
    expect(text()).toContain(
      "If the wallet's private key was exported before, whoever has that copy can still use it."
    );
    expect(text()).toContain("This request expires on 10 Dec 2026, 12:00 UTC.");
    expect(buttonNamed("Decline").disabled).toBe(false);
    expect(buttonNamed("Accept").disabled).toBe(false);
  });

  it("says a closed link no longer works, without claiming nothing changed", async () => {
    getOwnershipLink.mockResolvedValue(
      answer(404, { code: "request_closed", error: "Closed" })
    );

    await render();

    expect(heading()).toBe("This link no longer works");
    expect(text()).toContain("You may have accepted it already");
    expect(text()).not.toContain("Nothing changed");
    expect(container.querySelector('a[href="/"]')?.textContent).toBe(
      "Go to KeeperHub"
    );
  });

  it("tells another account to switch, naming who is signed in", async () => {
    getOwnershipLink.mockResolvedValue(
      answer(403, { code: "not_recipient", signedInAs: "kim@example.com" })
    );

    await render();

    expect(heading()).toBe("This request is for another account");
    expect(text()).toContain("You are signed in as kim@example.com.");
    expect(hasButton("Accept")).toBe(false);
    await click("Switch account");
    expect(signOut).toHaveBeenCalled();
  });

  it("says another account is signed in when the server names none", async () => {
    getOwnershipLink.mockResolvedValue(answer(403, { code: "not_recipient" }));

    await render();

    expect(text()).toContain("You are signed in with another account.");
    expect(text()).not.toContain("signed in as .");
  });

  it.each([
    ["a lost connection", () => Promise.reject(new TypeError("offline"))],
    ["a server error", () => Promise.resolve(answer(500, { error: "boom" }))],
  ])("offers to try again after %s", async (_, reply) => {
    getOwnershipLink.mockImplementationOnce(reply);

    await render();

    expect(heading()).toBe("We could not load this request");
    getOwnershipLink.mockResolvedValue(answer(200, REQUEST));
    await click("Try again");
    expect(heading()).toBe("Become the Owner of Acme Ops?");
  });

  it("says nothing changed after Decline", async () => {
    await openRequest();
    declineOwnershipLink.mockResolvedValue(answer(200, { declined: true }));

    await click("Decline");
    // One tap only asks; nothing is sent yet.
    expect(declineOwnershipLink).not.toHaveBeenCalled();
    expect(text()).toContain("Decline this request? We tell Alex Rivera");
    await click("Decline request");

    expect(declineOwnershipLink).toHaveBeenCalledWith("tok_1");
    expect(heading()).toBe("You declined");
    expect(text()).toContain("Nothing changed. We let Alex Rivera know.");
  });

  it("shows a closed request when Decline finds it gone", async () => {
    await openRequest();
    declineOwnershipLink.mockResolvedValue(
      answer(404, { code: "request_closed" })
    );

    await click("Decline");
    await click("Decline request");

    expect(heading()).toBe("This link no longer works");
  });

  it("keeps the request when Decline is not confirmed", async () => {
    await openRequest();

    await click("Decline");
    await click("Keep request");

    expect(declineOwnershipLink).not.toHaveBeenCalled();
    expect(hasButton("Accept")).toBe(true);
  });

  it("shows the logo, who asked with their email, and who is signed in", async () => {
    getOwnershipLink.mockResolvedValue(
      answer(200, { ...REQUEST, fromEmail: "alex@example.com" })
    );
    await render();

    expect(
      container.querySelector('svg[aria-label="KeeperHub Logo"]')
    ).not.toBeNull();
    expect(text()).toContain("Alex Rivera (alex@example.com) asked you");
    expect(text()).toContain("Signed in as sam@example.com");
  });

  it("moves focus into the Decline confirm and back to Decline", async () => {
    await openRequest();
    buttonNamed("Decline").focus();

    await click("Decline");
    expect(document.activeElement).toBe(buttonNamed("Keep request"));
    const describedBy =
      buttonNamed("Keep request").getAttribute("aria-describedby");
    expect(
      describedBy && document.getElementById(describedBy)?.textContent
    ).toContain("Decline this request?");

    await click("Keep request");
    expect(document.activeElement).toBe(buttonNamed("Decline"));
  });

  it("shows the requester's email only when it is not already their name", async () => {
    getOwnershipLink.mockResolvedValue(
      answer(200, {
        ...REQUEST,
        fromName: "alex@example.com",
        fromEmail: "alex@example.com",
      })
    );
    await render();

    expect(text()).toContain("alex@example.com asked you");
    expect(text()).not.toContain("(alex@example.com)");
  });

  it("moves focus to the title when the view changes", async () => {
    await openRequest();
    expect(document.activeElement).toBe(container.querySelector("h1"));
    declineOwnershipLink.mockResolvedValue(answer(200, { declined: true }));

    await click("Decline");
    // A real click leaves focus on the button, which then goes away.
    buttonNamed("Decline request").focus();
    await click("Decline request");

    expect(heading()).toBe("You declined");
    expect(document.activeElement).toBe(container.querySelector("h1"));
  });

  it("keeps the request open when Decline fails", async () => {
    await openRequest();
    declineOwnershipLink.mockRejectedValue(new TypeError("offline"));

    await click("Decline");
    await click("Decline request");

    expect(alertText()).toBe("We could not decline the request. Try again.");
    expect(buttonNamed("Decline").disabled).toBe(false);
    expect(document.activeElement).toBe(buttonNamed("Decline"));
  });

  it("asks an email account without two-factor to set it up first", async () => {
    session.twoFactorEnabled = false;

    await openRequest();

    expect(
      container.querySelector('a[href="/settings/security"]')?.textContent
    ).toBe("Account security");
    expect(text()).toContain("It stays open until 10 Dec 2026, 12:00 UTC.");
    expect(buttonNamed("Accept").disabled).toBe(true);
    expect(buttonNamed("Decline").disabled).toBe(false);
  });
});

describe("ownership transfer page accept", () => {
  it("asks an email account for its codes, then makes it the Owner", async () => {
    await openRequest();
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(401, { code: "factors_required", error: "Codes required" })
    );

    await click("Accept");

    expect(acceptOwnershipLink).toHaveBeenLastCalledWith("tok_1", {});
    expect(container.querySelector('[data-testid="codes"]')).not.toBeNull();
    expect(hasButton("Accept")).toBe(false);

    type("111111", field("email-code"));
    type("222222", field("totp-code"));
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(200, { organizationId: "org_1" })
    );
    await click("Accept and become Owner");

    expect(acceptOwnershipLink).toHaveBeenLastCalledWith("tok_1", {
      code: "222222",
      emailOtp: "111111",
    });
    expect(heading()).toBe("You are now the Owner of Acme Ops");
    expect(text()).toContain("Alex Rivera is now an Admin.");
    expect(
      container.querySelector('a[href="/settings/org_1/organization"]')
        ?.textContent
    ).toBe("Open organization settings");
    expect(refetchOrganizations).toHaveBeenCalled();
  });

  it("stays on the codes after a wrong code", async () => {
    await openRequest();
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(401, { code: "factors_required" })
    );
    await click("Accept");
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(401, {
        code: "mfa_code_invalid",
        error: "Invalid authenticator code",
      })
    );

    await click("Accept and become Owner");

    expect(alertText()).toBe("Invalid authenticator code");
    expect(container.querySelector('[data-testid="codes"]')).not.toBeNull();
    expect(refetchOrganizations).not.toHaveBeenCalled();
  });

  it("has a wallet account with no other factor just sign", async () => {
    session.email = WALLET_EMAIL;
    signStepUpChallenge.mockResolvedValue("0xsig");
    await openRequest();
    acceptOwnershipLink
      .mockResolvedValueOnce(
        answer(401, {
          code: "signature_required",
          challenge: "c1",
          required: ["wallet"],
        })
      )
      .mockResolvedValueOnce(answer(200, { organizationId: "org_1" }));

    await click("Accept");

    expect(signStepUpChallenge).toHaveBeenCalledWith("c1");
    expect(acceptOwnershipLink).toHaveBeenLastCalledWith("tok_1", {
      signature: "0xsig",
    });
    expect(heading()).toBe("You are now the Owner of Acme Ops");
  });

  it("asks a wallet account for its codes, then signs to accept", async () => {
    session.email = WALLET_EMAIL;
    signStepUpChallenge.mockResolvedValue("0xsig");
    await openRequest();
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(401, {
        code: "signature_required",
        challenge: "c1",
        required: ["wallet", "totp"],
      })
    );

    await click("Accept");

    expect(signStepUpChallenge).not.toHaveBeenCalled();
    type("222222", field("accept-wallet-totp"));
    acceptOwnershipLink
      .mockResolvedValueOnce(
        answer(401, {
          code: "signature_required",
          challenge: "c2",
          required: ["wallet", "totp"],
        })
      )
      .mockResolvedValueOnce(answer(200, { organizationId: "org_1" }));
    await click("Sign and accept");

    expect(signStepUpChallenge).toHaveBeenCalledWith("c2");
    expect(acceptOwnershipLink).toHaveBeenLastCalledWith("tok_1", {
      code: "222222",
      signature: "0xsig",
    });
    expect(heading()).toBe("You are now the Owner of Acme Ops");
  });

  it.each([
    ["request_closed", 404, "This link no longer works"],
    ["not_recipient", 403, "This request is for another account"],
  ])("shows why when accept answers %s", async (code, status, title) => {
    await openRequest();
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(401, { code: "factors_required" })
    );
    await click("Accept");
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(status, { code, error: "Refused." })
    );
    getOwnershipLink.mockResolvedValue(answer(status, { code }));

    await click("Accept and become Owner");

    expect(heading()).toBe(title);
    expect(hasButton("Accept")).toBe(false);
    expect(refetchOrganizations).not.toHaveBeenCalled();
  });

  it("lets a lost answer be tried again", async () => {
    await openRequest();
    acceptOwnershipLink.mockRejectedValueOnce(new TypeError("offline"));

    await click("Accept");

    expect(alertText()).toBe(UNCONFIRMED);
    expect(buttonNamed("Accept").disabled).toBe(false);
    expect(heading()).toBe("Become the Owner of Acme Ops?");
  });

  it("after a refused accept, the closed view says it may have gone through", async () => {
    await openRequest();
    acceptOwnershipLink.mockRejectedValueOnce(new TypeError("offline"));
    await click("Accept");
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(404, { code: "request_closed", error: "Closed." })
    );
    getOwnershipLink.mockResolvedValue(answer(404, { code: "request_closed" }));

    await click("Accept");

    expect(heading()).toBe("This link no longer works");
    expect(text()).toContain("You may have accepted it already");
    expect(text()).toContain(
      "Check your role under Settings > Organization > Users"
    );
  });

  it("shows the unsure message after a server error", async () => {
    await openRequest();
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(500, { error: "Failed to accept ownership" })
    );

    await click("Accept");

    expect(alertText()).toBe(UNCONFIRMED);
    expect(buttonNamed("Accept").disabled).toBe(false);
  });
});

describe("the execution digest checkbox", () => {
  const digestBox = (): HTMLButtonElement | null =>
    container.querySelector('button[role="checkbox"]');

  async function openWithDigest(): Promise<void> {
    getOwnershipLink.mockResolvedValue(
      answer(200, { ...REQUEST, offerDigest: true })
    );
    await render();
  }

  it("is not shown when there is nothing to take over", async () => {
    await openRequest();
    expect(digestBox()).toBeNull();
    expect(text()).not.toContain("execution digest");
  });

  it("is ticked, named and described", async () => {
    await openWithDigest();
    const box = digestBox();
    expect(box?.getAttribute("aria-checked")).toBe("true");
    expect(
      container.querySelector(`label[for="${box?.id}"]`)?.textContent
    ).toBe("Get the execution digest instead of Alex Rivera");
    expect(
      document.getElementById(box?.getAttribute("aria-describedby") ?? "")
        ?.textContent
    ).toContain("Alex Rivera stops getting it either way.");
  });

  it("sends the choice with every try", async () => {
    await openWithDigest();
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(401, { code: "factors_required", error: "Codes required" })
    );
    await click("Accept");
    expect(acceptOwnershipLink).toHaveBeenLastCalledWith("tok_1", {
      takeOverDigest: true,
    });

    type("111111", field("email-code"));
    type("222222", field("totp-code"));
    acceptOwnershipLink.mockResolvedValueOnce(
      answer(200, { organizationId: "org_1" })
    );
    await click("Accept and become Owner");
    expect(acceptOwnershipLink).toHaveBeenLastCalledWith("tok_1", {
      code: "222222",
      emailOtp: "111111",
      takeOverDigest: true,
    });
  });

  it("sends false when unticked", async () => {
    await openWithDigest();
    await act(async () => {
      digestBox()?.click();
      await settle();
    });
    acceptOwnershipLink.mockResolvedValueOnce(answer(500));
    await click("Accept");
    expect(acceptOwnershipLink).toHaveBeenLastCalledWith("tok_1", {
      takeOverDigest: false,
    });
  });

  async function untick(): Promise<void> {
    await act(async () => {
      digestBox()?.click();
      await settle();
    });
  }

  it("cannot be changed while the request is being sent", async () => {
    await openWithDigest();
    acceptOwnershipLink.mockReturnValueOnce(new Promise(() => undefined));
    await click("Accept");
    expect(digestBox()?.disabled).toBe(true);
  });

  it("keeps an unticked choice when going back from the codes", async () => {
    await openWithDigest();
    await untick();
    acceptOwnershipLink.mockResolvedValue(
      answer(401, { code: "factors_required", error: "Codes required" })
    );
    await click("Accept");
    await click("Back");
    expect(digestBox()?.getAttribute("aria-checked")).toBe("false");

    acceptOwnershipLink.mockClear();
    await click("Accept");
    expect(acceptOwnershipLink).toHaveBeenLastCalledWith("tok_1", {
      takeOverDigest: false,
    });
  });

  // A wallet account is only asked when it confirmed an email, so the server
  // always wants the emailed code from it too.
  it("keeps an unticked choice for a wallet account through code and signature", async () => {
    session.email = WALLET_EMAIL;
    await openWithDigest();
    await untick();
    const challenge = (id: string): Response =>
      answer(401, {
        code: "signature_required",
        challenge: id,
        required: ["wallet", "email"],
      });
    acceptOwnershipLink.mockResolvedValueOnce(challenge("c1"));
    await click("Accept");

    type("111111", field("accept-wallet-email-otp"));
    signStepUpChallenge.mockRejectedValueOnce(new Error("rejected"));
    acceptOwnershipLink.mockResolvedValueOnce(challenge("c2"));
    await click("Sign and accept");

    signStepUpChallenge.mockResolvedValueOnce("0xsig");
    acceptOwnershipLink
      .mockResolvedValueOnce(challenge("c3"))
      .mockResolvedValueOnce(answer(200, { organizationId: "org_1" }));
    await click("Sign and accept");
    expect(acceptOwnershipLink).toHaveBeenLastCalledWith("tok_1", {
      signature: "0xsig",
      emailOtp: "111111",
      takeOverDigest: false,
    });
    for (const [, body] of acceptOwnershipLink.mock.calls) {
      expect(body).toMatchObject({ takeOverDigest: false });
    }
  });
});
