// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  remove: vi.fn(),
  isStillMember: vi.fn(),
  contents: vi.fn(),
  sign: vi.fn(),
  toastError: vi.fn(),
  notice: vi.fn(),
  cancel: vi.fn(),
  toastSuccess: vi.fn(),
  email: "alex@example.com",
  sent: {} as object,
}));
vi.mock("@/lib/hooks/use-organization-notice", () => ({
  refreshOrganizationNotice: mocks.notice,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
  }: {
    href: string;
    children: React.ReactNode;
    onClick?: () => void;
  }) => (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        onClick?.();
      }}
    >
      {children}
    </a>
  ),
}));
vi.mock("@/lib/hooks/use-organization", () => ({
  useOrganization: () => ({ organization: null }),
}));
vi.mock("@/lib/api-client", () => ({
  cancelOrganizationDeletion: mocks.cancel,
  getOrganizationDeletion: mocks.check,
  isStillMember: mocks.isStillMember,
  getOrganizationContents: mocks.contents,
  postOrganizationDeletion: mocks.remove,
}));
vi.mock("@/lib/wallet/step-up-client", () => ({
  signStepUpChallenge: mocks.sign,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { email: mocks.email } } }),
}));
vi.mock("sonner", () => ({
  toast: {
    error: mocks.toastError,
    info: vi.fn(),
    success: mocks.toastSuccess,
  },
}));
// The shared code steps, reduced to a submit with both codes filled in.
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
    <div>
      <button
        onClick={() => {
          dual.setTotpCode("111111");
          dual.setEmailOtp("222222");
        }}
        type="button"
      >
        Fill
      </button>
      <button onClick={() => onSubmit()} type="button">
        {submitLabel}
      </button>
    </div>
  ),
}));

import { DeleteOrganizationDialog } from "@/components/organization/delete-organization-dialog";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WALLET_EMAIL = `0x${"ab".repeat(20)}@wallet.keeperhub.com`;
const UNCONFIRMED =
  "We could not confirm whether the organization was deleted. Check your list of organizations.";
const onOpenChange = vi.fn();
const onDeleted = vi.fn(async () => undefined);
const onNavigate = vi.fn();
let container: HTMLDivElement;
let root: Root;

const answer = (status: number, body: unknown = {}): Response =>
  new Response(JSON.stringify(body), { status });
const askCodes = () => answer(401, { code: "factors_required" });

const text = (): string =>
  document.body.querySelector('[role="alertdialog"]')?.textContent ?? "";
const button = (label: string): HTMLButtonElement | undefined =>
  [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label
  );

async function settle(work: () => void): Promise<void> {
  await act(async () => {
    work();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const click = (label: string): Promise<void> =>
  settle(() => {
    const found = button(label);
    if (!found) {
      throw new Error(`no ${label} button`);
    }
    found.click();
  });

const type = (value: string): Promise<void> =>
  settle(() => {
    const input = document.body.querySelector<HTMLInputElement>("input");
    if (input) {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });

/** Opens or closes it; `show` also types the name where it is asked for. */
const render = (open: boolean): Promise<void> =>
  settle(() =>
    root.render(
      <DeleteOrganizationDialog
        onDeleted={onDeleted}
        onNavigate={onNavigate}
        onOpenChange={onOpenChange}
        open={open}
        organization={{ id: "org-1", name: "Acme" }}
      />
    )
  );

const tick = (): Promise<void> =>
  settle(() =>
    document.body.querySelector<HTMLButtonElement>('[role="checkbox"]')?.click()
  );

const show = async (open = true): Promise<void> => {
  await render(open);
  await type("Acme");
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.email = "alex@example.com";
  mocks.check.mockImplementation(async () => answer(200, { atOnce: true }));
  mocks.isStillMember.mockResolvedValue(true);
  mocks.contents.mockRejectedValue(new Error("not asked for here"));
  mocks.sent = { name: "Acme", confirmed: false };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("DeleteOrganizationDialog", () => {
  it("says what goes, and deletes nothing on opening", async () => {
    await show();
    expect(text()).toContain("Delete Acme?");
    expect(text()).toContain("This cannot be undone.");
    expect(text()).toContain("was never used");
    expect(mocks.contents).not.toHaveBeenCalled();
    expect(text()).toContain("Backup codes do not work here.");
    expect(mocks.check).toHaveBeenCalledExactlyOnceWith("org-1");
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("holds Continue until the check has answered", async () => {
    let reply: (value: Response) => void = () => undefined;
    mocks.check.mockReturnValue(
      new Promise<Response>((resolve) => {
        reply = resolve;
      })
    );
    await show();
    expect(button("Checking...")?.disabled).toBe(true);
    await settle(() => reply(answer(200, { atOnce: true })));
    await type("acme");
    expect(button("Continue")?.disabled).toBe(true);
    await type(" Acme ");
    expect(button("Continue")?.disabled).toBe(false);
  });

  describe("when it waits 72 hours", () => {
    const until = "2027-01-02T03:04:00.000Z";
    beforeEach(() => {
      mocks.check.mockImplementation(async () =>
        answer(200, { atOnce: false })
      );
    });

    it("lists what is in it and asks to confirm the rest", async () => {
      await show();
      expect(text()).toContain("72 hours after you confirm");
      expect(text()).toContain("restore it for 30 days");
      expect(mocks.contents).toHaveBeenCalledExactlyOnceWith("org-1");
      expect(button("Continue")?.disabled).toBe(true);
      await tick();
      expect(button("Continue")?.disabled).toBe(false);
    });

    const checkbox = () =>
      document.body.querySelector<HTMLButtonElement>('[role="checkbox"]');
    const TOKENS = {
      money: [
        {
          verdict: "confirm",
          chainId: 1,
          network: "Ethereum",
          place: "wallet",
          address: "0x1",
          symbol: "TOK",
          amount: "7",
          raw: "7",
          tokenAddress: "0xb",
        },
      ],
      leftovers: [],
      unreadableNetworks: [],
      tooManyTokens: [],
      feesNeeded: [],
      payments: [],
      plan: { state: "none" },
      invoices: [],
    };

    it("takes no confirmation before the list is there", async () => {
      let reply: (value: unknown) => void = () => undefined;
      mocks.contents.mockReturnValue(
        new Promise((resolve) => {
          reply = resolve;
        })
      );
      await show();
      expect(checkbox()?.disabled).toBe(true);
      await settle(() => reply(TOKENS));
      expect(text()).toContain("without a known price that are still there");
      expect(checkbox()?.disabled).toBe(false);
      await tick();
      expect(button("Continue")?.disabled).toBe(false);
    });

    it("asks again when a list comes after one that failed", async () => {
      await show();
      expect(text()).toContain("KeeperHub could not show what is still in it");
      await tick();
      expect(button("Continue")?.disabled).toBe(false);
      mocks.contents.mockResolvedValue(TOKENS);
      await click("Check again");
      expect(text()).toContain("without a known price that are still there");
      expect(button("Continue")?.disabled).toBe(true);
    });

    it("says before when the money must be out", async () => {
      mocks.check.mockImplementation(async () =>
        answer(200, { atOnce: false, deleteAfter: until })
      );
      await show();
      expect(text()).toContain("before 2 Jan 2027, 03:04 UTC");
    });

    it("shows the date of an open one and cancels it", async () => {
      mocks.check.mockImplementation(async () =>
        answer(409, {
          code: "organization_delete_open",
          error: "Asked for.",
          deleteAfter: until,
        })
      );
      mocks.cancel
        .mockResolvedValueOnce(answer(500, { error: "Try later." }))
        .mockResolvedValueOnce(
          answer(200, { planUntil: "2027-02-03T03:04:00.000Z" })
        );
      await render(true);
      expect(text()).toContain("Acme will be deleted on 2 Jan 2027, 03:04 UTC");
      await click("Cancel deletion");
      expect(mocks.toastError).toHaveBeenCalledWith("Try later.");
      expect(onOpenChange).not.toHaveBeenCalled();
      await click("Cancel deletion");
      expect(mocks.cancel).toHaveBeenLastCalledWith("org-1");
      expect(mocks.toastSuccess.mock.lastCall?.[0]).toContain(
        "until 3 Feb 2027"
      );
      expect(mocks.notice).toHaveBeenCalled();
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it.each([
      [{ isRunning: true }, "Acme is being deleted now"],
      [
        { triesUntil: "2027-01-09T03:04:00.000Z" },
        "Acme could not be deleted yet",
      ],
    ])("shows no date that is over: %o", async (state, title) => {
      mocks.check.mockImplementation(async () =>
        answer(409, {
          code: "organization_delete_open",
          deleteAfter: until,
          ...state,
        })
      );
      await render(true);
      expect(text()).toContain(title);
      expect(text()).not.toContain("2 Jan 2027");
      expect(button("Cancel deletion")).toBeDefined();
    });

    it("starts the wait, says until when and shows the banner", async () => {
      mocks.remove
        .mockResolvedValueOnce(askCodes())
        .mockResolvedValueOnce(
          answer(200, { deleted: false, deleteAfter: until })
        );
      await show();
      await tick();
      await click("Continue");
      await click("Fill");
      await click("Start the deletion");
      expect(mocks.remove).toHaveBeenLastCalledWith(
        "org-1",
        expect.objectContaining({ name: "Acme", confirmed: true })
      );
      expect(onDeleted).not.toHaveBeenCalled();
      expect(mocks.notice).toHaveBeenCalled();
      expect(mocks.toastSuccess.mock.lastCall?.[0]).toContain(
        "2 Jan 2027, 03:04 UTC"
      );
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it("says where to look when the answer is lost", async () => {
      mocks.remove
        .mockResolvedValueOnce(askCodes())
        .mockRejectedValue(new TypeError("offline"));
      await show();
      await tick();
      await click("Continue");
      await click("Fill");
      await click("Start the deletion");
      expect(text()).toContain("whether the deletion was started");
      expect(mocks.notice).toHaveBeenCalled();
    });

    it("links to Account security without an address", async () => {
      mocks.check.mockImplementation(async () =>
        answer(409, { code: "no_email_address", error: "No address." })
      );
      await show();
      expect(document.body.querySelector("a")?.getAttribute("href")).toBe(
        "/settings/security"
      );
      expect(button("Continue")).toBeUndefined();
    });
  });

  it("shows a refusal on opening and offers only Close", async () => {
    mocks.check.mockImplementation(async () =>
      answer(409, {
        code: "organization_has_wallet",
        error: "It has a wallet.",
      })
    );
    await show();
    expect(text()).toContain("It has a wallet.");
    expect(document.body.querySelector("a")).toBeNull();
    expect(text()).toContain("Acme cannot be deleted now");
    expect(text()).not.toContain("cannot be undone");
    expect(button("Continue")).toBeUndefined();
    await click("Close");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("can go on when the check itself fails: the delete checks again", async () => {
    mocks.check.mockRejectedValue(new TypeError("offline"));
    await show();
    await tick();
    expect(button("Continue")?.disabled).toBe(false);
  });

  it("deletes with both codes, then closes and tells its caller", async () => {
    mocks.remove
      .mockResolvedValueOnce(askCodes())
      .mockResolvedValueOnce(answer(200));
    await show();
    await click("Continue");
    expect(onDeleted).not.toHaveBeenCalled();
    await click("Fill");
    await click("Delete organization");
    expect(mocks.remove.mock.calls).toEqual([
      ["org-1", mocks.sent],
      ["org-1", { code: "111111", emailOtp: "222222", ...mocks.sent }],
    ]);
    expect(onDeleted).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("signs with the wallet instead", async () => {
    mocks.email = WALLET_EMAIL;
    mocks.sign.mockResolvedValue("0xsig");
    mocks.remove
      .mockResolvedValueOnce(
        answer(401, {
          code: "signature_required",
          challenge: "sign me",
          required: ["wallet"],
        })
      )
      .mockResolvedValueOnce(answer(200));
    await show();
    await click("Continue");
    expect(mocks.remove).toHaveBeenLastCalledWith("org-1", {
      signature: "0xsig",
      ...mocks.sent,
    });
    expect(onDeleted).toHaveBeenCalledOnce();
  });

  it.each([
    [409, "organization_has_records"],
    [409, "organization_has_members"],
    [409, "organization_plan_changed"],
    [409, "organization_busy"],
    [503, "organization_plan_unreadable"],
    [403, "not_owner"],
  ])("ends on a refusal after the codes (%s %s)", async (status, code) => {
    mocks.remove
      .mockResolvedValueOnce(askCodes())
      .mockResolvedValueOnce(answer(status, { code, error: "Refused." }));
    await show();
    await click("Continue");
    await click("Fill");
    await click("Delete organization");
    expect(text()).toContain("Refused.");
    expect(button("Continue")).toBeUndefined();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it.each([
    ["on opening", mocks.check],
    ["on Continue", mocks.remove],
  ])("links to the set-up when two-factor is missing: %s", async (_, call) => {
    call.mockImplementation(async () =>
      answer(403, { code: "mfa_not_enrolled", error: "Turn on two-factor" })
    );
    await show();
    if (call === mocks.remove) {
      await click("Continue");
    }
    expect(text()).toContain("Turn on two-factor.");
    expect(text()).toContain("Delete Acme?");
    const link = document.body.querySelector("a");
    expect(link?.getAttribute("href")).toMatch(/^\/enroll-mfa\?next=/);
    await settle(() => link?.click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it("goes on as deleted when it is gone after no answer", async () => {
    mocks.isStillMember.mockResolvedValue(false);
    mocks.remove
      .mockResolvedValueOnce(askCodes())
      .mockRejectedValue(new TypeError("offline"));
    await show();
    await click("Continue");
    await click("Fill");
    await click("Delete organization");
    expect(mocks.isStillMember).toHaveBeenCalledWith("org-1");
    expect(onDeleted).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("goes on as deleted when a second try finds it gone", async () => {
    mocks.isStillMember
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(false);
    mocks.remove
      .mockResolvedValueOnce(askCodes())
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockImplementation(async () =>
        answer(403, { code: "not_owner", error: "Only the Owner" })
      );
    await show();
    await click("Continue");
    await click("Fill");
    await click("Delete organization");
    expect(onDeleted).not.toHaveBeenCalled();
    await click("Fill");
    await click("Delete organization");
    expect(onDeleted).toHaveBeenCalledOnce();
  });

  it.each(["email_send_failed", "organization_plan_unreadable"])(
    "shows the server's own text for %s",
    async (code) => {
      mocks.remove.mockImplementation(async () =>
        answer(503, { code, error: "The server says why." })
      );
      await show();
      await click("Continue");
      expect(text()).toContain("The server says why.");
    }
  );

  it("does not say nothing changed when a signed delete gets no answer", async () => {
    mocks.email = WALLET_EMAIL;
    mocks.sign.mockResolvedValue("0xsig");
    mocks.remove
      .mockResolvedValueOnce(
        answer(401, {
          code: "signature_required",
          challenge: "sign me",
          required: ["wallet"],
        })
      )
      .mockRejectedValue(new TypeError("offline"));
    await show();
    await click("Continue");
    expect(text()).toContain(UNCONFIRMED);
    expect(text()).not.toContain("Nothing was changed");
  });

  it.each([
    ["no connection", () => Promise.reject(new TypeError("offline"))],
    ["a server error", async () => answer(500, { code: "server_x" })],
  ])(
    "says nothing was changed when it could not even ask: %s",
    async (_, reply) => {
      mocks.remove.mockImplementation(reply);
      await show();
      await click("Continue");
      expect(text()).toContain("Nothing was changed. Try again.");
      expect(text()).not.toContain(UNCONFIRMED);
      expect(button("Continue")?.disabled).toBe(false);
    }
  );

  it("goes on as deleted when reopened after a lost answer", async () => {
    mocks.isStillMember.mockResolvedValueOnce(undefined);
    mocks.remove
      .mockResolvedValueOnce(askCodes())
      .mockRejectedValue(new TypeError("offline"));
    await show();
    await click("Continue");
    await click("Fill");
    await click("Delete organization");
    expect(text()).toContain(UNCONFIRMED);
    mocks.isStillMember.mockResolvedValue(false);
    mocks.check.mockImplementation(async () =>
      answer(403, { code: "not_owner", error: "Only the Owner" })
    );
    await show(false);
    await show();
    expect(onDeleted).toHaveBeenCalledOnce();
  });

  it.each([
    ["the list cannot be read", undefined, "Was Acme deleted?", UNCONFIRMED],
    ["it is still there", true, "Acme cannot be deleted now", "Only the Owner"],
  ])("stays open when reopened and %s", async (_, listed, title, message) => {
    mocks.isStillMember.mockResolvedValue(undefined);
    mocks.remove
      .mockResolvedValueOnce(askCodes())
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockImplementation(async () =>
        answer(403, { code: "not_owner", error: "Only the Owner" })
      );
    await show();
    await click("Continue");
    await click("Fill");
    await click("Delete organization");
    // A second try, with the list still unreadable.
    await click("Fill");
    await click("Delete organization");
    expect(text()).toContain("Was Acme deleted?");
    mocks.isStillMember.mockResolvedValue(listed);
    mocks.check.mockImplementation(async () =>
      answer(403, { code: "not_owner", error: "Only the Owner" })
    );
    await show(false);
    await show();
    expect(text()).toContain(title);
    expect(text()).toContain(message);
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("does not say deleted on opening when the user was only removed", async () => {
    mocks.isStillMember.mockResolvedValue(false);
    mocks.check.mockImplementation(async () =>
      answer(403, { code: "not_owner", error: "Only the Owner" })
    );
    await show();
    expect(text()).toContain("Only the Owner");
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("does not say deleted when the user was only removed", async () => {
    mocks.isStillMember.mockResolvedValue(false);
    mocks.remove.mockImplementation(async () =>
      answer(403, { code: "not_owner", error: "Only the Owner" })
    );
    await show();
    await click("Continue");
    expect(text()).toContain("Only the Owner");
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it.each([
    [409, "organization_has_wallet", true],
    [409, "organization_has_records", true],
    [409, "organization_has_members", true],
    [409, "organization_has_plan", true],
    [409, "organization_delete_open", true],
    [403, "not_owner", false],
  ])("lists what is still in it: %s %s, %s", async (status, code, listed) => {
    mocks.check.mockImplementation(async () =>
      answer(status, { code, error: "Refused." })
    );
    await show();
    expect(mocks.contents).toHaveBeenCalledTimes(listed ? 1 : 0);
  });

  it("links to Billing also when the plan refuses after Continue", async () => {
    mocks.remove.mockImplementation(async () =>
      answer(409, { code: "organization_has_plan", error: "Paid plan." })
    );
    await show();
    await click("Continue");
    expect(text()).toContain("Paid plan.");
    expect(document.body.querySelector("a")?.getAttribute("href")).toBe(
      "/settings/org-1/billing"
    );
  });

  it("links to Billing when a paid plan refuses", async () => {
    mocks.check.mockImplementation(async () =>
      answer(409, { code: "organization_has_plan", error: "Paid plan." })
    );
    await show();
    const link = document.body.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/settings/org-1/billing");
    await settle(() => link?.click());
    expect(onNavigate).toHaveBeenCalledOnce();
  });
});
