// @vitest-environment jsdom
import { act, createContext, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Radix Select does not open in jsdom, so its options render as buttons.
vi.mock("@/components/ui/select", () => {
  const Pick = createContext<(value: string) => void>(() => undefined);
  return {
    Select: ({
      children,
      onValueChange,
    }: {
      children: React.ReactNode;
      onValueChange: (value: string) => void;
    }) => <Pick.Provider value={onValueChange}>{children}</Pick.Provider>,
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: React.ReactNode }) => (
      <div>{children}</div>
    ),
    SelectSeparator: () => <hr />,
    SelectItem: ({
      value,
      children,
      description,
      disabled,
    }: {
      value: string;
      children: React.ReactNode;
      description?: React.ReactNode;
      disabled?: boolean;
    }) => {
      const pick = useContext(Pick);
      return (
        <button
          data-option={value}
          disabled={disabled}
          onClick={() => pick(value)}
          title={typeof description === "string" ? description : undefined}
          type="button"
        >
          {children}
        </button>
      );
    },
  };
});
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
const { postTransferOwnership, signStepUpChallenge, session, toastSuccess } =
  vi.hoisted(() => ({
    postTransferOwnership: vi.fn(),
    signStepUpChallenge: vi.fn(),
    toastSuccess: vi.fn(),
    session: {
      email: "alex@example.com",
      twoFactorEnabled: true as boolean | undefined,
    },
  }));
vi.mock("@/lib/api-client", () => ({ postTransferOwnership }));
vi.mock("@/lib/wallet/step-up-client", () => ({ signStepUpChallenge }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: {
      user: {
        email: session.email,
        twoFactorEnabled: session.twoFactorEnabled,
      },
    },
  }),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: toastSuccess },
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
// The shared code steps, reduced to two fields and a submit.
vi.mock("@/components/auth/dual-factor-steps", () => ({
  DualFactorSteps: ({
    dual,
    onSubmit,
    submitLabel,
  }: {
    dual: {
      setTotpCode: (v: string) => void;
      setEmailOtp: (v: string) => void;
    };
    onSubmit: () => Promise<void>;
    submitLabel: string;
  }) => (
    <div data-label={submitLabel} data-testid="codes">
      <input
        id="email-code"
        onChange={(e) => dual.setEmailOtp(e.target.value)}
      />
      <input
        id="totp-code"
        onChange={(e) => dual.setTotpCode(e.target.value)}
      />
      <button onClick={() => onSubmit()} type="button">
        Submit codes
      </button>
    </div>
  ),
}));

import type { OrgMember } from "@/components/settings/hub/hooks/use-org-members";
import { MembersTable } from "@/components/settings/hub/members/members-table";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ORG_NAME = "Acme Ops";
const RESEND_FAILED = "We could not send a new code. Try again.";
const UNCONFIRMED =
  "We could not confirm the request was sent. Check the Users list before trying again.";
const WALLET_EMAIL = `0x${"ab".repeat(20)}@wallet.keeperhub.com`;

function person(id: string, name: string, role: string): OrgMember {
  return {
    id,
    userId: `u_${id}`,
    role,
    createdAt: new Date("2026-01-01"),
    user: { name, email: `${id}@example.com` },
  };
}

const OWNER = person("m_owner", "Alex Rivera", "owner");
const ADMIN = person("m_admin", "Sam Lee", "admin");
const MEMBER = person("m_member", "Kim Park", "member");

let container: HTMLDivElement;
let root: Root;
const onRoleChange = vi.fn();
const onRequested = vi.fn(async () => undefined);

// An open request to one member, as the Users page passes it.
const pendingFor = (memberId: string, name: string) => ({
  memberId,
  name,
  expiresAt: "2026-12-10T12:00:00.000Z",
});

function render(
  asOwner: boolean,
  pending: ReturnType<typeof pendingFor> | null = null
): void {
  act(() =>
    root.render(
      <MembersTable
        canManage
        currentMemberId={asOwner ? OWNER.id : ADMIN.id}
        identifiers={new Map()}
        loading={false}
        members={[OWNER, ADMIN, MEMBER]}
        onRemove={vi.fn()}
        onRoleChange={onRoleChange}
        transfer={
          asOwner
            ? {
                organizationId: "org_1",
                organizationName: ORG_NAME,
                onRequested,
                pending,
              }
            : undefined
        }
        updatingId={null}
      />
    )
  );
}

function rowOf(name: string): HTMLElement {
  const row = [...container.querySelectorAll("tr")].find((tr) =>
    tr.textContent?.includes(name)
  );
  if (!row) {
    throw new Error(`no row for ${name}`);
  }
  return row as HTMLElement;
}

function dialog(): HTMLElement | null {
  return document.body.querySelector('[role="alertdialog"]');
}

function buttonNamed(label: string): HTMLButtonElement {
  const found = [...(dialog()?.querySelectorAll("button") ?? [])].find(
    (b) => b.textContent?.trim() === label
  );
  if (!found) {
    throw new Error(`no ${label} button`);
  }
  return found;
}

function confirmField(): HTMLInputElement {
  return document.getElementById(
    "transferOwnershipConfirmation"
  ) as HTMLInputElement;
}

function type(value: string, input = confirmField()): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function openTransfer(): void {
  const option = rowOf("Sam Lee").querySelector('[data-option="owner"]');
  act(() => (option as HTMLButtonElement).click());
}

function answer(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status });
}

// What the server answers once the request is saved; no role changes yet.
const SENT_BODY = {
  status: "pending",
  newOwnerMemberId: "m_admin",
  expiresAt: "2026-12-10T12:00:00.000Z",
};

async function click(label: string): Promise<void> {
  await act(async () => {
    buttonNamed(label).click();
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
  });
}

function field(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  session.email = "alex@example.com";
  session.twoFactorEnabled = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("MembersTable ownership transfer", () => {
  it("offers Owner on admin rows only, and only to the owner", () => {
    render(true);
    const ownerOption = (name: string) =>
      rowOf(name).querySelector<HTMLButtonElement>('[data-option="owner"]');
    expect(ownerOption("Sam Lee")?.disabled).toBe(false);
    // Other rows show it switched off, saying why.
    expect(ownerOption("Kim Park")?.disabled).toBe(true);
    expect(ownerOption("Kim Park")?.title).toBe("Make them an Admin first.");

    render(false);
    expect(container.querySelector('[data-option="owner"]')).toBeNull();
  });

  it("never offers to remove the owner", () => {
    render(false);
    expect(
      rowOf("Alex Rivera").querySelector('[aria-label^="Remove"]')
    ).toBeNull();
    expect(
      rowOf("Kim Park").querySelector('[aria-label^="Remove"]')
    ).not.toBeNull();
  });

  it("opens the confirm dialog instead of changing the role", () => {
    render(true);
    openTransfer();

    expect(onRoleChange).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain("Ask Sam Lee to become the Owner?");
    const text = dialog()?.textContent ?? "";
    expect(text).toContain(
      "KeeperHub does not use the organization wallet's email to sign in or to approve key exports. If the wallet's private key was exported before, whoever has that copy can still use it."
    );
  });

  it("says nothing changes until the admin accepts, within 7 days", () => {
    render(true);
    openTransfer();
    const text = dialog()?.textContent ?? "";

    expect(text).toContain(
      "We email them at m_admin@example.com to accept. Nothing changes until they do."
    );
    expect(text).toContain(
      "They have 7 days to accept. Until then you can resend the email or cancel the request. If it expires, nothing changes; send a new one."
    );
    expect(text).toContain(
      "If you get the execution digest (the scheduled email summary of runs) and they do not, and they have a verified email, they choose whether to get it instead of you. Whatever they choose, you stop getting it, and can subscribe again later. If they are not asked, you keep getting it."
    );
    expect(text).toContain(
      "They become the Owner: withdrawing funds, exporting the wallet key, held payments, billing and plans, requiring two-factor for all members, and exporting the audit trail move to them."
    );
    expect(text).toContain(
      "You can still manage workflows, members and every setting not listed below."
    );
    expect(text).toContain("When they accept, you become an Admin.");
    // A long address wraps at its "@" before it breaks mid-word.
    expect(
      dialog()?.querySelector('[data-email-part="domain"]')?.textContent
    ).toBe("@example.com");
    expect(text).toContain("Only the new Owner can make you the Owner again.");
    expect(text).not.toContain("replaces");
  });

  it("warns that a new request replaces the open one to someone else", () => {
    render(true, pendingFor("m_other", "Lee Chan"));
    openTransfer();

    expect(dialog()?.textContent).toContain(
      "This replaces your request to Lee Chan. Their link stops working."
    );
  });

  it("points to Resend when the same admin was already asked", () => {
    render(true, pendingFor(ADMIN.id, "Sam Lee"));
    openTransfer();

    expect(dialog()?.textContent).toContain(
      "You already asked them. Sending again replaces that request and its link."
    );
  });

  it("says removing the asked admin cancels the request too", () => {
    const cancelledToo =
      "Your request for them to become the Owner is cancelled too.";
    const removeConfirm = (name: string): string => {
      const remove = container.querySelector<HTMLButtonElement>(
        `button[aria-label="Remove ${name}"]`
      );
      act(() => remove?.click());
      const text = dialog()?.textContent ?? "";
      act(() =>
        [...(dialog()?.querySelectorAll("button") ?? [])]
          .find((b) => b.textContent === "Cancel")
          ?.click()
      );
      return text;
    };
    render(true, pendingFor(ADMIN.id, "Sam Lee"));

    expect(removeConfirm("Sam Lee")).toContain(cancelledToo);
    expect(removeConfirm("Kim Park")).not.toContain(cancelledToo);
  });

  it("marks only the asked admin's row as an ownership request pending", () => {
    render(true, pendingFor(ADMIN.id, "Sam Lee"));

    expect(rowOf("Sam Lee").textContent).toContain("Ownership request pending");
    expect(rowOf("Kim Park").textContent).not.toContain(
      "Ownership request pending"
    );
    expect(rowOf("Alex Rivera").textContent).not.toContain(
      "Ownership request pending"
    );

    render(true, null);
    expect(container.textContent).not.toContain("Ownership request pending");
  });

  it("shows no pending mark to anyone but the owner", () => {
    render(false);

    expect(container.textContent).not.toContain("Ownership request pending");
  });

  it("enables Continue only once the organization name is typed exactly", () => {
    render(true);
    openTransfer();
    const next = buttonNamed("Continue");

    expect(next.disabled).toBe(true);
    type("acme ops");
    expect(next.disabled).toBe(true);
    type("Acme Op");
    expect(next.disabled).toBe(true);
    type("  Acme Ops ");
    expect(next.disabled).toBe(false);
  });

  it("asks for the emailed and authenticator codes, then sends the request", async () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, { code: "factors_required", error: "Codes required" })
    );

    await click("Continue");

    expect(postTransferOwnership).toHaveBeenLastCalledWith(
      "org_1",
      ADMIN.id,
      {}
    );
    const codes = dialog()?.querySelector('[data-testid="codes"]');
    expect(codes?.getAttribute("data-label")).toBe("Send request");
    expect(onRequested).not.toHaveBeenCalled();

    type("111111", field("email-code"));
    type("222222", field("totp-code"));
    postTransferOwnership.mockResolvedValueOnce(answer(200, SENT_BODY));
    await click("Submit codes");

    expect(postTransferOwnership).toHaveBeenLastCalledWith("org_1", ADMIN.id, {
      code: "222222",
      emailOtp: "111111",
    });
    expect(onRequested).toHaveBeenCalledWith(ADMIN, true);
    expect(dialog()).toBeNull();
  });

  it("stays on the codes after a wrong code", async () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, { code: "factors_required" })
    );
    await click("Continue");
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, {
        code: "mfa_code_invalid",
        error: "Invalid authenticator code",
      })
    );

    await click("Submit codes");

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Invalid authenticator code"
    );
    expect(dialog()?.querySelector('[data-testid="codes"]')).not.toBeNull();
    expect(onRequested).not.toHaveBeenCalled();
  });

  it("has a wallet account with no other factor just sign", async () => {
    session.email = WALLET_EMAIL;
    signStepUpChallenge.mockResolvedValue("0xsig");
    postTransferOwnership
      .mockResolvedValueOnce(
        answer(401, {
          code: "signature_required",
          challenge: "c1",
          required: ["wallet"],
        })
      )
      .mockResolvedValueOnce(answer(200, SENT_BODY));
    render(true);
    openTransfer();
    type(ORG_NAME);

    await click("Continue");

    expect(signStepUpChallenge).toHaveBeenCalledWith("c1");
    expect(postTransferOwnership).toHaveBeenLastCalledWith("org_1", ADMIN.id, {
      signature: "0xsig",
    });
    expect(onRequested).toHaveBeenCalledWith(ADMIN, true);
  });

  it("asks a wallet account for its codes, then signs a fresh challenge", async () => {
    session.email = WALLET_EMAIL;
    signStepUpChallenge.mockResolvedValue("0xsig");
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, {
        code: "signature_required",
        challenge: "c1",
        required: ["wallet", "totp", "email"],
      })
    );
    render(true);
    openTransfer();
    type(ORG_NAME);

    await click("Continue");

    expect(signStepUpChallenge).not.toHaveBeenCalled();
    const sign = buttonNamed("Sign and send");
    expect(sign.disabled).toBe(true);
    type("111111", field("transfer-wallet-email-otp"));
    type("222222", field("transfer-wallet-totp"));
    expect(sign.disabled).toBe(false);

    postTransferOwnership
      .mockResolvedValueOnce(
        answer(401, {
          code: "signature_required",
          challenge: "c2",
          required: ["wallet", "totp", "email"],
        })
      )
      .mockResolvedValueOnce(answer(200, SENT_BODY));
    await click("Sign and send");

    expect(signStepUpChallenge).toHaveBeenCalledWith("c2");
    expect(postTransferOwnership).toHaveBeenLastCalledWith("org_1", ADMIN.id, {
      code: "222222",
      emailOtp: "111111",
      signature: "0xsig",
    });
    expect(onRequested).toHaveBeenCalledWith(ADMIN, true);
  });

  it("keeps the wallet codes on screen after a wrong code", async () => {
    session.email = WALLET_EMAIL;
    signStepUpChallenge.mockResolvedValue("0xsig");
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, {
        code: "signature_required",
        challenge: "c1",
        required: ["wallet", "totp"],
      })
    );
    render(true);
    openTransfer();
    type(ORG_NAME);
    await click("Continue");
    type("999999", field("transfer-wallet-totp"));
    // The server checks the codes only once the signature comes with them.
    postTransferOwnership
      .mockResolvedValueOnce(
        answer(401, { code: "signature_required", challenge: "c2" })
      )
      .mockResolvedValueOnce(
        answer(401, {
          code: "mfa_code_invalid",
          error: "Invalid authenticator code",
        })
      );

    await click("Sign and send");

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Invalid authenticator code"
    );
    expect(field("transfer-wallet-totp")).not.toBeNull();
    expect(field("transfer-wallet-totp").value).toBe("");
    expect(onRequested).not.toHaveBeenCalled();
  });

  it("sends a wallet account a new email code on Resend", async () => {
    session.email = WALLET_EMAIL;
    const challenge = answer(401, {
      code: "signature_required",
      challenge: "c1",
      required: ["wallet", "email"],
    });
    postTransferOwnership.mockResolvedValueOnce(challenge);
    render(true);
    openTransfer();
    type(ORG_NAME);
    await click("Continue");
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, {
        code: "signature_required",
        challenge: "c2",
        required: ["wallet", "email"],
      })
    );

    await click("Resend");

    expect(postTransferOwnership).toHaveBeenLastCalledWith(
      "org_1",
      ADMIN.id,
      {}
    );
    expect(toastSuccess).toHaveBeenCalledWith("We emailed you a new code");
    expect(dialog()?.querySelector('[role="alert"]')).toBeNull();
  });

  it("does not claim a new code when Resend gets any other answer", async () => {
    session.email = WALLET_EMAIL;
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, {
        code: "signature_required",
        challenge: "c1",
        required: ["wallet", "email"],
      })
    );
    render(true);
    openTransfer();
    type(ORG_NAME);
    await click("Continue");
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, { error: "Unauthorized" })
    );

    await click("Resend");

    expect(toastSuccess).not.toHaveBeenCalled();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Unauthorized"
    );
  });

  it.each([
    [
      "a lost connection",
      RESEND_FAILED,
      () => Promise.reject(new TypeError("offline")),
    ],
    [
      "a server error",
      RESEND_FAILED,
      () =>
        Promise.resolve(answer(500, { error: "Failed to transfer ownership" })),
    ],
    [
      "a failed email",
      "Email failed",
      () =>
        Promise.resolve(
          answer(503, { code: "email_send_failed", error: "Email failed" })
        ),
    ],
  ])(
    "says Resend failed after %s, without reloading the roles",
    async (_, message, reply) => {
      session.email = WALLET_EMAIL;
      postTransferOwnership.mockResolvedValueOnce(
        answer(401, {
          code: "signature_required",
          challenge: "c1",
          required: ["wallet", "email"],
        })
      );
      render(true);
      openTransfer();
      type(ORG_NAME);
      await click("Continue");
      postTransferOwnership.mockImplementationOnce(reply);

      await click("Resend");

      const alert = dialog()?.querySelector('[role="alert"]')?.textContent;
      expect(alert).toBe(message);
      expect(buttonNamed("Resend")).toBeTruthy();
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(onRequested).not.toHaveBeenCalled();
    }
  );

  it("claims no new code when the account no longer asks for one", async () => {
    session.email = WALLET_EMAIL;
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, {
        code: "signature_required",
        challenge: "c1",
        required: ["wallet", "email"],
      })
    );
    render(true);
    openTransfer();
    type(ORG_NAME);
    await click("Continue");
    expect(
      dialog()?.querySelector("#transfer-wallet-email-otp")
    ).not.toBeNull();
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, {
        code: "signature_required",
        challenge: "c2",
        required: ["wallet"],
      })
    );

    await click("Resend");

    expect(toastSuccess).not.toHaveBeenCalled();
    // The email field goes, so Sign and send no longer waits for it.
    expect(dialog()?.querySelector("#transfer-wallet-email-otp")).toBeNull();
  });

  it("shows a failed code email as retryable, without reloading the roles", async () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockResolvedValue(
      answer(503, { code: "email_send_failed", error: "Email failed" })
    );

    await click("Continue");

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Email failed"
    );
    expect(buttonNamed("Continue").disabled).toBe(false);
    expect(onRequested).not.toHaveBeenCalled();
  });

  it("reloads the roles when the request email fails after the codes passed", async () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, { code: "factors_required", error: "Codes required" })
    );
    await click("Continue");
    type("111111", field("email-code"));
    type("222222", field("totp-code"));
    postTransferOwnership.mockResolvedValueOnce(
      answer(503, { code: "email_send_failed", error: "Email failed" })
    );

    await click("Submit codes");

    // An earlier request it replaced is gone, so the list is re-read.
    expect(onRequested).toHaveBeenCalledWith(ADMIN, false);
  });

  it("reloads the roles when Resend is refused as no longer the owner", async () => {
    session.email = WALLET_EMAIL;
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, {
        code: "signature_required",
        challenge: "c1",
        required: ["wallet", "email"],
      })
    );
    render(true);
    openTransfer();
    type(ORG_NAME);
    await click("Continue");
    postTransferOwnership.mockResolvedValueOnce(
      answer(403, { code: "not_owner", error: "Only the owner" })
    );

    await click("Resend");

    expect(dialog()).toBeNull();
    expect(onRequested).toHaveBeenCalledWith(ADMIN, false);
  });

  it("asks a wallet account only for the factors it turned on", async () => {
    session.email = WALLET_EMAIL;
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, {
        code: "signature_required",
        challenge: "c1",
        required: ["wallet", "totp"],
      })
    );
    render(true);
    openTransfer();
    type(ORG_NAME);

    await click("Continue");

    expect(field("transfer-wallet-totp")).not.toBeNull();
    expect(field("transfer-wallet-email-otp")).toBeNull();
    type("222222", field("transfer-wallet-totp"));
    expect(buttonNamed("Sign and send").disabled).toBe(false);
  });

  it("sends an email account without two-factor to set it up first", () => {
    session.twoFactorEnabled = false;
    render(true);
    openTransfer();
    type(ORG_NAME);

    const setup = dialog()?.querySelector('a[href="/settings/security"]');
    expect(setup?.textContent).toBe("Account security");
    expect(confirmField().disabled).toBe(true);
    expect(buttonNamed("Continue").disabled).toBe(true);
  });

  it.each([
    [404, "target_not_found", "no longer in this organization"],
    [409, "target_unreachable", "We cannot email that Admin"],
    [409, "request_replaced", "Another request replaced this one"],
  ])("locks the dialog on %s %s", async (status, code, message) => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockResolvedValue(
      answer(status, { code, error: `${message}.` })
    );

    await click("Continue");

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
      message
    );
    expect(confirmField().disabled).toBe(true);
    expect(buttonNamed("Continue").disabled).toBe(true);
    expect(buttonNamed("Close")).toBeTruthy();
    expect(onRequested).toHaveBeenCalledWith(ADMIN, false);
  });

  it("keeps Continue on after a network failure so it can be retried", async () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockRejectedValue(new TypeError("Failed to fetch"));

    await click("Continue");

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      UNCONFIRMED
    );
    expect(buttonNamed("Continue").disabled).toBe(false);
    expect(buttonNamed("Cancel")).toBeTruthy();
    // It may have been sent, so the request and roles are reloaded.
    expect(onRequested).toHaveBeenCalledWith(ADMIN, false);
  });

  it("reloads the roles after a server error, which may hide a sent request", async () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockResolvedValue(answer(500, { error: "boom" }));

    await click("Continue");

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      UNCONFIRMED
    );
    expect(onRequested).toHaveBeenCalledWith(ADMIN, false);
  });

  it("shows a wallet's reason when it rejects with a plain object", async () => {
    session.email = WALLET_EMAIL;
    signStepUpChallenge.mockRejectedValue({
      code: 4001,
      message: "User denied message signature",
    });
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, { code: "signature_required", challenge: "c1", required: [] })
    );
    render(true);
    openTransfer();
    type(ORG_NAME);

    await click("Continue");

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "User denied message signature"
    );
  });

  it("keeps a refused wallet signature's own reason", async () => {
    session.email = WALLET_EMAIL;
    signStepUpChallenge.mockRejectedValue(
      new Error("You rejected the request")
    );
    postTransferOwnership.mockResolvedValueOnce(
      answer(401, { code: "signature_required", challenge: "c1", required: [] })
    );
    render(true);
    openTransfer();
    type(ORG_NAME);

    await click("Continue");

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "You rejected the request"
    );
    expect(onRequested).not.toHaveBeenCalled();
  });

  it("closes when the account first needs two-factor set up", async () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockResolvedValue(
      answer(403, { code: "mfa_not_enrolled", error: "Enable 2FA first" })
    );

    await click("Continue");

    expect(dialog()).toBeNull();
    // A guard refusal can mean the caller is no longer the owner.
    expect(onRequested).toHaveBeenCalledWith(ADMIN, false);
  });

  it("forgets the pick once the caller is no longer the owner", () => {
    render(true);
    openTransfer();
    expect(dialog()).not.toBeNull();

    // The reload shows the caller is no longer the owner...
    render(false);
    expect(dialog()).toBeNull();
    // ...and handing it back later does not reopen the old dialog.
    render(true);
    expect(dialog()).toBeNull();
  });

  it("opens fresh for the next admin after a cancel", () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    act(() => buttonNamed("Cancel").click());
    expect(dialog()).toBeNull();

    openTransfer();

    expect(confirmField().value).toBe("");
  });
});
