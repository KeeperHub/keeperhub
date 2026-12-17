import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const factors = vi.hoisted(() => ({
  requireAuthenticatorCode: vi.fn(async () => ({ ok: true })),
  requireDualFactor: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/mfa/dual-factor", () => factors);
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/email", () => ({ sendVerificationOTP: vi.fn() }));

import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { buildStepUpMessage, requireStepUp } from "@/lib/mfa/wallet-step-up";

describe("buildStepUpMessage", () => {
  it("keeps the plain message when there are no details", () => {
    expect(buildStepUpMessage("wallet_withdraw", "n1")).toBe(
      "KeeperHub action confirmation\n\nAction: wallet_withdraw\nNonce: n1"
    );
  });

  it("puts each detail on its own line, hidden characters spaced out", () => {
    const message = buildStepUpMessage("wallet_create", "n1", [
      "Organization: Acme",
      `New wallet: Ops\nNonce: forged${String.fromCharCode(0x20_2e)}`,
    ]);
    expect(message.split("\n")).toEqual([
      "KeeperHub action confirmation",
      "",
      "Action: wallet_create",
      "Organization: Acme",
      "New wallet: Ops Nonce: forged ",
      "Nonce: n1",
    ]);
  });
});

describe("requireStepUp routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sends email accounts to the authenticator alone for wallet creation", async () => {
    await requireStepUp({
      userId: "u1",
      email: "owner@example.com",
      action: STEP_UP_ACTIONS.walletCreate,
      code: "123456",
      emailOtp: "654321",
      headers: new Headers(),
    });
    expect(factors.requireAuthenticatorCode).toHaveBeenCalledWith({
      userId: "u1",
      action: STEP_UP_ACTIONS.walletCreate,
      code: "123456",
    });
    expect(factors.requireDualFactor).not.toHaveBeenCalled();
  });

  it("keeps the emailed code for other actions", async () => {
    await requireStepUp({
      userId: "u1",
      email: "owner@example.com",
      action: STEP_UP_ACTIONS.walletWithdraw,
      headers: new Headers(),
    });
    expect(factors.requireDualFactor).toHaveBeenCalled();
    expect(factors.requireAuthenticatorCode).not.toHaveBeenCalled();
  });
});
