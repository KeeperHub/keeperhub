// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  startWalletRequest: vi.fn(),
  resendWalletRequestCode: vi.fn(),
  confirmWalletRequest: vi.fn(),
}));
const toastError = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());

vi.mock("@/lib/wallet/wallet-api", () => api);
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: toastError, info: toastInfo },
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
vi.mock("@/hooks/use-visual-viewport-vars", () => ({
  useVisualViewportVars: (): void => undefined,
}));

import { AddWalletDialog } from "@/components/settings/hub/wallets/add-wallet-dialog";
import { STEP_UP_CODE } from "@/lib/mfa/step-up-policy";
import { WALLET_ERROR } from "@/lib/org-wallets/constants";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const onChanged = vi.fn();
const onOpenChange = vi.fn();

const ok = <T,>(data: T): { ok: true; data: T } => ({ ok: true, data });
const fail = (
  code: string,
  message = `refused: ${code}`,
  extra: Record<string, unknown> = {}
): { ok: false; error: Record<string, unknown> } => ({
  ok: false,
  error: { status: 400, code, message, ...extra },
});

const STARTED = ok({
  requestId: "req_1",
  codeExpiresAt: new Date().toISOString(),
  ownerFactors: ["totp"],
  resendsLeft: 2,
});

function setValue(id: string, value: string): void {
  const input = document.getElementById(id) as HTMLInputElement | null;
  if (!input) {
    throw new Error(`no #${id}`);
  }
  const set = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function buttonNamed(name: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  );
  if (!found) {
    throw new Error(`no ${name} button`);
  }
  return found;
}

async function click(name: string): Promise<void> {
  await act(async () => {
    buttonNamed(name).click();
    await Promise.resolve();
  });
}

const stepText = (): string =>
  document.body.textContent?.match(/Step \d of 3/)?.[0] ?? "";

function render(open = true): void {
  act(() =>
    root.render(
      <AddWalletDialog
        onChanged={onChanged}
        onOpenChange={onOpenChange}
        open={open}
        organizationId="org_1"
        organizationName="Acme"
      />
    )
  );
}

const fieldValue = (id: string): string | undefined =>
  (document.getElementById(id) as HTMLInputElement | null)?.value;

function submitFormOf(id: string): Promise<void> {
  const form = document.getElementById(id)?.closest("form");
  if (!form) {
    throw new Error(`no form around #${id}`);
  }
  return act(async () => {
    form.requestSubmit();
    await Promise.resolve();
  });
}

async function toCodeStep(): Promise<void> {
  render();
  setValue("addWalletLabel", "Ops");
  setValue("addWalletEmail", "ops@example.com");
  await click("Send code");
}

async function toOwnerStep(): Promise<void> {
  await toCodeStep();
  setValue("addWalletEmailCode", "123 456");
  await click("Continue");
  setValue("addWalletTotp", "654321");
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  for (const fn of Object.values(api)) {
    fn.mockReset();
  }
  api.startWalletRequest.mockResolvedValue(STARTED);
  onChanged.mockReset();
  onOpenChange.mockReset();
  toastError.mockReset();
  toastInfo.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("AddWalletDialog", () => {
  it("keeps only digits from a pasted code", async () => {
    await toCodeStep();
    setValue("addWalletEmailCode", "123 456");
    expect(
      (document.getElementById("addWalletEmailCode") as HTMLInputElement).value
    ).toBe("123456");
  });

  it.each([
    [WALLET_ERROR.CODE_INVALID, "Step 2 of 3", "addWalletEmailCode"],
    [WALLET_ERROR.CODE_EXPIRED, "Step 2 of 3", "addWalletEmailCode"],
    [WALLET_ERROR.LABEL_TAKEN, "Step 1 of 3", "addWalletLabel"],
    [WALLET_ERROR.EMAIL_TAKEN, "Step 1 of 3", "addWalletEmail"],
    [WALLET_ERROR.REQUEST_NOT_FOUND, "Step 1 of 3", "addWalletLabel"],
    [STEP_UP_CODE.MFA_CODE_INVALID, "Step 3 of 3", "addWalletTotp"],
    [WALLET_ERROR.CREATE_FAILED, "Step 3 of 3", "addWalletTotp"],
  ])("sends %s back to %s, focused on #%s", async (code, step, focused) => {
    api.confirmWalletRequest.mockResolvedValue(fail(code));
    await toOwnerStep();
    await click("Add wallet");
    expect(stepText()).toBe(step);
    expect(document.activeElement?.id).toBe(focused);
    expect(document.body.textContent).toContain(`refused: ${code}`);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it.each([
    WALLET_ERROR.AT_CAP,
    WALLET_ERROR.NOT_ENTERPRISE,
    WALLET_ERROR.ORG_HALTED,
    WALLET_ERROR.NOT_OWNER,
  ])(
    "closes and refreshes the card on %s, at confirm and at start",
    async (code) => {
      api.confirmWalletRequest.mockResolvedValue(fail(code));
      await toOwnerStep();
      await click("Add wallet");
      expect(toastError).toHaveBeenCalledWith(`refused: ${code}`);
      expect(onChanged).toHaveBeenCalledWith(null);
      expect(onOpenChange).toHaveBeenCalledWith(false);

      onChanged.mockReset();
      api.startWalletRequest.mockResolvedValue(fail(code));
      act(() => root.unmount());
      root = createRoot(container);
      await toCodeStep();
      expect(onChanged).toHaveBeenCalledWith(null);
    }
  );

  it("offers Start again once resends are used and the code is dead", async () => {
    api.startWalletRequest.mockResolvedValue(
      ok({ ...STARTED.data, resendsLeft: 0 })
    );
    api.confirmWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CODE_TRIES_USED)
    );
    await toOwnerStep();
    await click("Add wallet");
    expect(stepText()).toBe("Step 2 of 3");
    expect(document.body.textContent).toContain(
      "no more codes can be sent for this request. Start again"
    );
    await click("Start again");
    expect(stepText()).toBe("Step 1 of 3");
    expect(
      (document.getElementById("addWalletLabel") as HTMLInputElement).value
    ).toBe("Ops");
  });

  it("stays on step 1 when a new request waits on an earlier attempt", async () => {
    api.startWalletRequest.mockResolvedValue(
      fail(
        WALLET_ERROR.CREATE_PENDING,
        "Another wallet is still being added.",
        {
          status: 409,
        }
      )
    );
    render();
    setValue("addWalletLabel", "Ops");
    setValue("addWalletEmail", "ops@example.com");
    // A real click leaves focus on the button.
    buttonNamed("Send code").focus();
    await click("Send code");
    expect(stepText()).toBe("Step 1 of 3");
    expect(document.body.textContent).toContain(
      "Another wallet is still being added."
    );
    expect(document.activeElement?.id).toBe("addWalletLabel");
  });

  it("on a wait from step 1 after its own confirm waited, points to finishing it", async () => {
    api.confirmWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "Still finishing.", { status: 409 })
    );
    await toOwnerStep();
    await click("Add wallet");
    await click("Back");
    await click("Back");
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "A wallet is still being added.", {
        status: 409,
      })
    );
    await click("Send code");
    expect(stepText()).toBe("Step 1 of 3");
    expect(document.body.textContent).toContain(
      "Your earlier request is still being added. Wait about 3 minutes, then choose Enter that code to finish it. Choosing Send code here cancels that request and starts over."
    );
    expect(document.activeElement?.id).toBe("addWalletResume");
    await click("Enter that code");
    expect(stepText()).toBe("Step 2 of 3");
  });

  it("on a wait from step 1 after edited details, shows only the server text", async () => {
    api.confirmWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "Still finishing.", { status: 409 })
    );
    await toOwnerStep();
    await click("Add wallet");
    await click("Back");
    await click("Back");
    setValue("addWalletLabel", "Ops 2");
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "A wallet is still being added.", {
        status: 409,
      })
    );
    buttonNamed("Send code").focus();
    await click("Send code");
    expect(document.body.textContent).not.toContain("Your earlier request");
    expect(document.activeElement?.id).toBe("addWalletLabel");
  });

  it("does not point to a newer request than the one that waited", async () => {
    api.confirmWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "Still finishing.", { status: 409 })
    );
    await toOwnerStep();
    await click("Add wallet");
    await click("Back");
    await click("Back");
    setValue("addWalletLabel", "Ops 2");
    api.startWalletRequest.mockResolvedValueOnce(
      ok({ ...STARTED.data, requestId: "req_b" })
    );
    await click("Send code");
    expect(stepText()).toBe("Step 2 of 3");
    await click("Back");
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "A wallet is still being added.", {
        status: 409,
      })
    );
    await click("Send code");
    expect(document.body.textContent).toContain(
      "A wallet is still being added."
    );
    expect(document.body.textContent).not.toContain("Your earlier request");
  });

  it("forgets the wait once a later confirm is refused for another reason", async () => {
    api.confirmWalletRequest.mockResolvedValueOnce(
      fail(WALLET_ERROR.CREATE_PENDING, "Still finishing.", { status: 409 })
    );
    await toOwnerStep();
    await click("Add wallet");
    api.confirmWalletRequest.mockResolvedValueOnce(
      fail(STEP_UP_CODE.MFA_CODE_INVALID, "Wrong code.", { status: 401 })
    );
    setValue("addWalletTotp", "777777");
    await click("Add wallet");
    await click("Back");
    await click("Back");
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "A wallet is still being added.", {
        status: 409,
      })
    );
    await click("Send code");
    expect(document.body.textContent).not.toContain("Your earlier request");
  });

  it("treats a lost confirm answer as a possible wait of this request", async () => {
    api.confirmWalletRequest.mockResolvedValue({
      ok: false,
      error: { status: 0, code: null, message: "network", noAnswer: true },
    });
    await toOwnerStep();
    await click("Add wallet");
    await click("Back");
    await click("Back");
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "A wallet is still being added.", {
        status: 409,
      })
    );
    await click("Send code");
    expect(document.body.textContent).toContain(
      "Your earlier request may still be being added."
    );
  });

  it("is no longer sure once the wait has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      api.confirmWalletRequest.mockResolvedValue(
        fail(WALLET_ERROR.CREATE_PENDING, "Still finishing.", { status: 409 })
      );
      await toOwnerStep();
      await click("Add wallet");
      await click("Back");
      await click("Back");
      vi.setSystemTime(Date.now() + 4 * 60 * 1000);
      api.startWalletRequest.mockResolvedValue(
        fail(WALLET_ERROR.CREATE_PENDING, "A wallet is still being added.", {
          status: 409,
        })
      );
      await click("Send code");
      expect(document.body.textContent).toContain(
        "Your earlier request may still be being added."
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the wait when a refusal comes before the confirm route", async () => {
    api.confirmWalletRequest.mockResolvedValueOnce(
      fail(WALLET_ERROR.CREATE_PENDING, "Still finishing.", { status: 409 })
    );
    await toOwnerStep();
    await click("Add wallet");
    api.confirmWalletRequest.mockResolvedValueOnce(
      fail("ip_verification_required", "Verify your sign-in.", { status: 403 })
    );
    setValue("addWalletTotp", "777777");
    await click("Add wallet");
    await click("Back");
    await click("Back");
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "A wallet is still being added.", {
        status: 409,
      })
    );
    await click("Send code");
    expect(document.body.textContent).toContain(
      "Your earlier request is still being added."
    );
  });

  it("on a wait from step 1, shows only the server text when this request never waited", async () => {
    await toOwnerStep();
    await click("Back");
    await click("Back");
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_PENDING, "A wallet is still being added.", {
        status: 409,
      })
    );
    buttonNamed("Send code").focus();
    await click("Send code");
    expect(document.body.textContent).toContain(
      "A wallet is still being added."
    );
    expect(document.body.textContent).not.toContain(
      "If it is the one you started"
    );
    expect(document.activeElement?.id).toBe("addWalletLabel");
  });

  it("says Start again when no code was sent and no resends are left", async () => {
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.EMAIL_SEND_FAILED, "server text", {
        requestId: "req_2",
        ownerFactors: ["totp"],
      })
    );
    api.resendWalletRequestCode.mockResolvedValue(
      fail(WALLET_ERROR.RESEND_LIMIT, "No more codes.")
    );
    await toCodeStep();
    await click("Send a new code");
    await click("Back");
    await click("Continue that request");
    expect(document.body.textContent).toContain(
      "No code was sent for this request, and no more can be sent. Start again to get one."
    );
  });

  it("does not say a code was sent when going back after the email failed", async () => {
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.EMAIL_SEND_FAILED, "server text", {
        requestId: "req_2",
        ownerFactors: ["totp"],
      })
    );
    await toCodeStep();
    await click("Back");
    expect(document.body.textContent).toContain(
      "A request for ops@example.com is already open."
    );
    expect(document.body.textContent).not.toContain("A code was already sent");
    await click("Continue that request");
    expect(stepText()).toBe("Step 2 of 3");
    expect(document.body.textContent).toContain(
      "No code was sent for this request yet. Choose Send a new code to get one."
    );
  });

  it("goes to the code step when the email failed, without saying it was sent", async () => {
    api.startWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.EMAIL_SEND_FAILED, "server text", {
        requestId: "req_2",
        ownerFactors: ["wallet", "totp"],
      })
    );
    api.resendWalletRequestCode.mockResolvedValue(
      ok({ codeExpiresAt: new Date().toISOString(), resendsLeft: 1 })
    );
    await toCodeStep();
    expect(stepText()).toBe("Step 2 of 3");
    expect(document.body.textContent).toContain(
      "The code email to ops@example.com did not go out."
    );
    expect(document.body.textContent).not.toContain("Code sent to");
    await click("Send a new code");
    expect(api.resendWalletRequestCode).toHaveBeenCalledWith("org_1", "req_2");
    expect(document.body.textContent).toContain("Code sent to");

    setValue("addWalletEmailCode", "123456");
    await click("Continue");
    expect(buttonNamed("Sign and add wallet")).toBeTruthy();
  });

  it("asks for the code instead of sending a short one", async () => {
    await toCodeStep();
    setValue("addWalletEmailCode", "12");
    await click("Continue");
    expect(stepText()).toBe("Step 2 of 3");
    expect(document.body.textContent).toContain(
      "Enter the 6-digit code from the email."
    );
  });
  it("closes and reloads the list when the request was already used", async () => {
    api.confirmWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.REQUEST_USED, "used", { walletId: "w_1" })
    );
    await toOwnerStep();
    await click("Add wallet");
    expect(toastInfo).toHaveBeenCalledWith("This wallet was already added.");
    expect(onChanged).toHaveBeenCalledWith(null);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    // The request is done: reopening starts from step 1.
    render(false);
    render(true);
    expect(stepText()).toBe("Step 1 of 3");
    expect(fieldValue("addWalletLabel")).toBe("");
  });

  it("reloads the list and says to check it when no answer came back", async () => {
    api.confirmWalletRequest.mockResolvedValue({
      ok: false,
      error: {
        status: 0,
        code: null,
        message: "No answer from the server.",
        noAnswer: true,
      },
    });
    await toOwnerStep();
    await click("Add wallet");
    expect(onChanged).toHaveBeenCalledWith(null);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(stepText()).toBe("Step 3 of 3");
    // One message, saying both ways forward.
    const shown = [
      ...document.body.querySelectorAll('[role="alert"], [role="status"]'),
    ]
      .map((node) => node.textContent ?? "")
      .filter((text) => text.length > 0);
    expect(shown).toEqual([
      "No answer from the server. The wallet may have been added: enter a new authenticator code to finish, or close this and check the list.",
    ]);
  });

  it("on create_pending from confirm, keeps step 3 and the email code only", async () => {
    api.confirmWalletRequest.mockResolvedValue(
      fail(
        WALLET_ERROR.CREATE_PENDING,
        "Still finishing. Try again in a few minutes.",
        {
          status: 409,
        }
      )
    );
    await toOwnerStep();
    // A real click leaves focus on the button.
    buttonNamed("Add wallet").focus();
    await click("Add wallet");
    expect(stepText()).toBe("Step 3 of 3");
    expect(document.body.textContent).toContain(
      "Still finishing. Try again in a few minutes."
    );
    // The timed-out attempt may have used it; the email code is still good.
    expect(fieldValue("addWalletTotp")).toBe("");
    expect(document.activeElement?.id).toBe("addWalletTotp");
    setValue("addWalletTotp", "777777");
    await click("Add wallet");
    expect(api.confirmWalletRequest).toHaveBeenLastCalledWith(
      "org_1",
      "req_1",
      {
        walletEmailCode: "123456",
        code: "777777",
      }
    );
  });

  it("submits each step's form, so Enter works", async () => {
    render();
    setValue("addWalletLabel", "Ops");
    setValue("addWalletEmail", "ops@example.com");
    await submitFormOf("addWalletEmail");
    expect(api.startWalletRequest).toHaveBeenCalledWith(
      "org_1",
      "Ops",
      "ops@example.com"
    );
    setValue("addWalletEmailCode", "123456");
    await submitFormOf("addWalletEmailCode");
    expect(stepText()).toBe("Step 3 of 3");
    api.confirmWalletRequest.mockResolvedValue(
      fail(WALLET_ERROR.CREATE_FAILED)
    );
    setValue("addWalletTotp", "654321");
    await submitFormOf("addWalletTotp");
    expect(api.confirmWalletRequest).toHaveBeenCalledWith("org_1", "req_1", {
      walletEmailCode: "123456",
      code: "654321",
    });
  });

  it("closes on Esc at the code step and keeps the open request", async () => {
    await toCodeStep();
    setValue("addWalletEmailCode", "123456");
    act(() => {
      document.getElementById("addWalletEmailCode")?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    render(false);
    render(true);
    expect(stepText()).toBe("Step 2 of 3");
    expect(fieldValue("addWalletEmailCode")).toBe("123456");
    expect(document.body.textContent).toContain("Code sent to ops@example.com");
  });

  it("sends a stale code back to step 2 on reopen, clearing both codes", async () => {
    await toOwnerStep();
    await click("Cancel");
    render(false);
    const later = Date.now() + 11 * 60 * 1000;
    const now = vi.spyOn(Date, "now").mockReturnValue(later);
    render(true);
    now.mockRestore();
    expect(stepText()).toBe("Step 2 of 3");
    expect(fieldValue("addWalletEmailCode")).toBe("");
    expect(document.body.textContent).toContain(
      "That code has expired. Send a new code."
    );
    setValue("addWalletEmailCode", "222222");
    await click("Continue");
    expect(fieldValue("addWalletTotp")).toBe("");
  });

  it("says Start again for an expired code when no resends are left", async () => {
    api.startWalletRequest.mockResolvedValue(
      ok({ ...STARTED.data, resendsLeft: 0 })
    );
    await toOwnerStep();
    await click("Cancel");
    render(false);
    const later = Date.now() + 11 * 60 * 1000;
    const now = vi.spyOn(Date, "now").mockReturnValue(later);
    render(true);
    now.mockRestore();
    expect(document.body.textContent).toContain(
      "That code has expired. Start again to get a new one."
    );
  });

  it("drops a kept request once it has expired", async () => {
    await toCodeStep();
    await click("Cancel");
    render(false);
    const later = Date.now() + 25 * 60 * 60 * 1000;
    const now = vi.spyOn(Date, "now").mockReturnValue(later);
    render(true);
    now.mockRestore();
    expect(stepText()).toBe("Step 1 of 3");
    expect(fieldValue("addWalletLabel")).toBe("");
  });

  it("offers the code step again while the label and email are unchanged", async () => {
    await toCodeStep();
    await click("Back");
    expect(document.body.textContent).toContain(
      "A code was already sent to ops@example.com."
    );
    await click("Enter that code");
    expect(stepText()).toBe("Step 2 of 3");
    await click("Back");
    setValue("addWalletLabel", "Ops 2");
    expect(document.body.textContent).not.toContain("Enter that code");
  });

  it("names an expired code when going back to it from step 1", async () => {
    await toCodeStep();
    await click("Back");
    const later = Date.now() + 11 * 60 * 1000;
    const now = vi.spyOn(Date, "now").mockReturnValue(later);
    await click("Enter that code");
    now.mockRestore();
    expect(stepText()).toBe("Step 2 of 3");
    expect(document.body.textContent).toContain(
      "That code has expired. Send a new code."
    );
  });

  it("keeps the authenticator code on an email-code error, and clears it on a step-up error", async () => {
    api.confirmWalletRequest.mockResolvedValue(fail(WALLET_ERROR.CODE_INVALID));
    await toOwnerStep();
    await click("Add wallet");
    expect(stepText()).toBe("Step 2 of 3");
    setValue("addWalletEmailCode", "111111");
    await click("Continue");
    expect(fieldValue("addWalletTotp")).toBe("654321");

    api.confirmWalletRequest.mockResolvedValue(
      fail(STEP_UP_CODE.MFA_CODE_INVALID)
    );
    await click("Add wallet");
    expect(fieldValue("addWalletTotp")).toBe("");
  });

  it("marks the field in error and ties it to the error text", async () => {
    api.startWalletRequest.mockResolvedValue(fail(WALLET_ERROR.LABEL_TAKEN));
    await toCodeStep();
    const field = document.getElementById("addWalletLabel");
    expect(field?.getAttribute("aria-invalid")).toBe("true");
    expect(field?.getAttribute("aria-describedby")).toBe(
      "addWalletLabelHelp addWalletError"
    );
    expect(document.getElementById("addWalletError")?.textContent).toContain(
      `refused: ${WALLET_ERROR.LABEL_TAKEN}`
    );
    expect(
      document.getElementById("addWalletEmail")?.getAttribute("aria-invalid")
    ).toBe("false");
  });

  it("says once that no more codes can be sent", async () => {
    const limit = "No more codes can be sent for this request.";
    api.resendWalletRequestCode.mockResolvedValue(
      fail(WALLET_ERROR.RESEND_LIMIT, limit)
    );
    await toCodeStep();
    await click("Send a new code");
    expect(document.body.textContent?.split(limit).length).toBe(2);
    expect(buttonNamed("Start again")).toBeTruthy();
  });

  it("shows the wallet's own error only in the console", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    api.confirmWalletRequest.mockResolvedValue({
      ok: false,
      error: {
        status: 0,
        code: null,
        message:
          "Your wallet could not sign. Check it is connected and try again.",
        detail: "provider.request is not a function",
      },
    });
    await toOwnerStep();
    await click("Add wallet");
    expect(document.body.textContent).not.toContain("provider.request");
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      "provider.request is not a function"
    );
    warn.mockRestore();
  });
});
