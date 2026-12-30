import { symmetricEncrypt } from "better-auth/crypto";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { select, remove } = vi.hoisted(() => ({
  select: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: { select, delete: remove } }));
vi.mock("@/lib/email", () => ({ sendVerificationOTP: vi.fn() }));

import { resetDualFactorRateLimitState } from "@/lib/mfa/dual-factor-rate-limit";
import { buildStepUpMessage, requireStepUp } from "@/lib/mfa/wallet-step-up";

const KEY = "unit-test-server-secret-32-bytes-long";
const wallet = privateKeyToAccount(`0x${"6f".repeat(32)}`);
const ACTION = "wallet_withdraw";

const rows = (found: unknown[]) => {
  const limit = () => Promise.resolve(found);
  return {
    from: () => ({ where: () => ({ limit, orderBy: () => ({ limit }) }) }),
  };
};
const deletes = (found: unknown[]) => ({
  where: () => ({ returning: () => Promise.resolve(found) }),
});

describe("requireStepUp for a wallet user with an email", () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv("BETTER_AUTH_SECRET", KEY);
    resetDualFactorRateLimitState();
    const encrypt = (data: string) => symmetricEncrypt({ key: KEY, data });
    select
      .mockReturnValueOnce(rows([{ address: wallet.address }]))
      .mockReturnValueOnce(rows([]))
      .mockReturnValueOnce(rows([{ stepUpEmail: "ada@example.com" }]))
      .mockReturnValueOnce(rows([{ id: "n", value: await encrypt("nonce") }]))
      .mockReturnValueOnce(rows([{ id: "e", value: await encrypt("123456") }]));
  });

  const confirm = async () =>
    requireStepUp({
      userId: "user_1",
      email: `${wallet.address.toLowerCase()}@wallet.keeperhub.com`,
      action: ACTION,
      headers: new Headers(),
      signature: await wallet.signMessage({
        message: buildStepUpMessage(ACTION, "nonce"),
      }),
      emailOtp: "123456",
    });

  it("accepts the signature and the code", async () => {
    remove.mockReturnValue(deletes([{ id: "row" }]));
    expect(await confirm()).toEqual({ ok: true });
  });

  it("asks for a new code when this one is used up", async () => {
    remove.mockReturnValue(deletes([]));
    expect(await confirm()).toMatchObject({
      status: 401,
      code: "email_code_invalid",
    });
  });
});
