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
    }: {
      value: string;
      children: React.ReactNode;
    }) => {
      const pick = useContext(Pick);
      return (
        <button data-option={value} onClick={() => pick(value)} type="button">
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
const { postTransferOwnership, runWalletStepUp, session } = vi.hoisted(() => ({
  postTransferOwnership: vi.fn(),
  runWalletStepUp: vi.fn(),
  session: { email: "alex@example.com" },
}));
vi.mock("@/components/settings/hub/hooks/use-org-members", () => ({
  postTransferOwnership,
}));
vi.mock("@/lib/wallet/step-up-client", () => ({ runWalletStepUp }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { email: session.email } } }),
}));
// The shared code steps, reduced to two fields and a submit.
vi.mock("@/components/auth/dual-factor-steps", () => ({
  DualFactorSteps: ({
    dual,
    onSubmit,
  }: {
    dual: {
      setTotpCode: (v: string) => void;
      setEmailOtp: (v: string) => void;
    };
    onSubmit: () => Promise<void>;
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
const onTransferred = vi.fn(async () => undefined);

function render(asOwner: boolean): void {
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
                onTransferred,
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
    expect(
      rowOf("Sam Lee").querySelector('[data-option="owner"]')
    ).not.toBeNull();
    expect(rowOf("Kim Park").querySelector('[data-option="owner"]')).toBeNull();

    render(false);
    expect(container.querySelector('[data-option="owner"]')).toBeNull();
  });

  it("opens the confirm dialog instead of changing the role", () => {
    render(true);
    openTransfer();

    expect(onRoleChange).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain("Make Sam Lee the owner?");
    const wallets = dialog()?.querySelector(
      'a[href="/settings/org_1/wallets"]'
    );
    expect(wallets?.textContent).toBe("Wallets");
    expect(dialog()?.textContent).toContain(
      "The organization wallet stays linked to the email it was created with."
    );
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

  it("asks for the emailed and authenticator codes, then transfers", async () => {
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
    expect(dialog()?.querySelector('[data-testid="codes"]')).not.toBeNull();
    expect(onTransferred).not.toHaveBeenCalled();

    type("111111", field("email-code"));
    type("222222", field("totp-code"));
    postTransferOwnership.mockResolvedValueOnce(answer(200, { success: true }));
    await click("Submit codes");

    expect(postTransferOwnership).toHaveBeenLastCalledWith("org_1", ADMIN.id, {
      code: "222222",
      emailOtp: "111111",
    });
    expect(onTransferred).toHaveBeenCalledWith(ADMIN, true);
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
    expect(onTransferred).not.toHaveBeenCalled();
  });

  it("has a wallet account sign instead of typing codes", async () => {
    session.email = `0x${"ab".repeat(20)}@wallet.keeperhub.com`;
    runWalletStepUp.mockImplementation(
      (send: (extra: { signature: string }) => Promise<Response>) =>
        send({ signature: "0xsig" })
    );
    postTransferOwnership.mockResolvedValue(answer(200, { success: true }));
    render(true);
    openTransfer();
    type(ORG_NAME);

    await click("Sign and transfer");

    expect(postTransferOwnership).toHaveBeenCalledWith("org_1", ADMIN.id, {
      signature: "0xsig",
    });
    expect(onTransferred).toHaveBeenCalledWith(ADMIN, true);
  });

  it("locks the dialog when the server says nothing can change", async () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockResolvedValue(
      answer(404, { error: "That member is no longer in this organization." })
    );

    await click("Continue");

    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
      "no longer in this organization"
    );
    expect(confirmField().disabled).toBe(true);
    expect(buttonNamed("Continue").disabled).toBe(true);
    expect(buttonNamed("Close")).toBeTruthy();
    expect(onTransferred).toHaveBeenCalledWith(ADMIN, false);
  });

  it("keeps Continue on after a network failure so it can be retried", async () => {
    render(true);
    openTransfer();
    type(ORG_NAME);
    postTransferOwnership.mockRejectedValue(new TypeError("Failed to fetch"));

    await click("Continue");

    expect(dialog()?.querySelector('[role="alert"]')).not.toBeNull();
    expect(buttonNamed("Continue").disabled).toBe(false);
    expect(buttonNamed("Cancel")).toBeTruthy();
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
    expect(onTransferred).not.toHaveBeenCalled();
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
