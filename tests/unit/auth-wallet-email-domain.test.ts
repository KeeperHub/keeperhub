import { describe, expect, it, vi } from "vitest";

vi.mock("ioredis", () => ({ Redis: class {} }));
vi.mock("@/lib/auth/signup-email-policy", () => ({
  signupEmailRefusal: vi.fn(() => Promise.resolve(null)),
  signInCodeRefusal: vi.fn(() => Promise.resolve(null)),
}));

import { auth } from "@/lib/auth";

const ADDRESS = "0x52908400098527886E0F7030069857D2E4169EE7";
const WALLET_EMAIL = `${ADDRESS}@wallet.keeperhub.com`;

type Ctx = { path?: string } | null;
type BeforeHook = (
  user: Record<string, unknown>,
  context: Ctx
) => Promise<unknown>;

function beforeHook(): BeforeHook {
  const hook = auth.options.databaseHooks?.user?.create?.before;
  if (!hook) {
    throw new Error("user.create.before hook is not registered");
  }
  return hook as unknown as BeforeHook;
}

const siweCtx: Ctx = { path: "/siwe/verify" };

describe("user.create.before wallet email domain", () => {
  it("refuses a wallet-domain email from email sign-up", async () => {
    await expect(
      beforeHook()(
        { email: WALLET_EMAIL, name: "x" },
        { path: "/sign-up/email" }
      )
    ).rejects.toThrow("reserved");
  });

  it("refuses a wallet-domain email without a request context", async () => {
    await expect(
      beforeHook()({ email: WALLET_EMAIL, name: "x" }, null)
    ).rejects.toThrow("reserved");
  });

  it("refuses a wallet-domain email from an OAuth callback", async () => {
    await expect(
      beforeHook()(
        { email: WALLET_EMAIL, name: "x" },
        { path: "/callback/:id" }
      )
    ).rejects.toThrow("reserved");
  });

  it("refuses a malformed local part during SIWE verify", async () => {
    await expect(
      beforeHook()({ email: "abc@wallet.keeperhub.com", name: "x" }, siweCtx)
    ).rejects.toThrow("reserved");
  });

  it("allows the SIWE verify flow to create its own wallet user", async () => {
    const result = (await beforeHook()(
      { email: WALLET_EMAIL, name: ADDRESS },
      siweCtx
    )) as { data: { name: string } };
    expect(result.data.name).not.toBe(ADDRESS);
  });

  it("leaves normal emails unaffected", async () => {
    await expect(
      beforeHook()(
        { email: "person@example.com", name: "P" },
        { path: "/sign-up/email" }
      )
    ).resolves.toBeUndefined();
  });
});
