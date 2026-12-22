import "dotenv/config";
import { createHmac } from "node:crypto";
import { symmetricEncrypt } from "better-auth/crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { privateKeyToAccount } from "viem/accounts";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");
vi.mock("@/lib/email", () => ({
  sendVerificationOTP: vi.fn(async () => true),
}));

import { twoFactor, users, walletAddress } from "@/lib/db/schema";
import { resetDualFactor } from "@/lib/mfa/dual-factor-rate-limit";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { acceptSignInTotp, recordAcceptedTotp } from "@/lib/mfa/step-up-totp";
import { requireStepUp } from "@/lib/mfa/wallet-step-up";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_step_up_";
const SERVER_SECRET = "db-test-server-secret-32-bytes-long!";
const TOTP_SECRET = "JBSWY3DPEHPK3PXP";
const KEY = `0x${"11".repeat(32)}` as const;
const account = privateKeyToAccount(KEY);
const WALLET_USER = `${PREFIX}wallet`;
const WALLET_EMAIL = `${account.address.toLowerCase()}@wallet.keeperhub.com`;
const NO_TOTP_USER = `${PREFIX}nototp`;
const DETAILS = ["Organization: Acme", "New wallet: Ops"];

/** The authenticator code for the current 30-second step. */
function totpNow(): string {
  const step = Math.floor(Date.now() / 1000 / 30);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", Buffer.from(TOTP_SECRET, "utf8"))
    .update(counter)
    .digest();
  const offset = (hmac.at(-1) ?? 0) & 0xf;
  const value =
    ((hmac[offset] & 0x7f) << 24) |
    (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) |
    hmac[offset + 3];
  return (value % 1_000_000).toString().padStart(6, "0");
}

describe.skipIf(SKIP)("wallet-account step-up (db-backed)", () => {
  let queryClient: ReturnType<typeof postgres>;
  let seedDb: ReturnType<typeof drizzle>;
  let encryptedSecret = "";

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM verifications WHERE identifier LIKE ${`%${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  async function confirm(
    action: string,
    extra: { code?: string; signature?: string; details?: string[] }
  ): ReturnType<typeof requireStepUp> {
    return await requireStepUp({
      userId: WALLET_USER,
      email: WALLET_EMAIL,
      action,
      headers: new Headers(),
      details: extra.details ?? DETAILS,
      code: extra.code,
      signature: extra.signature,
    });
  }

  async function signedConfirm(
    action: string,
    code: string,
    signedDetails: string[] = DETAILS
  ): ReturnType<typeof requireStepUp> {
    const first = await confirm(action, { code, details: signedDetails });
    if (first.ok || !first.challenge) {
      throw new Error("expected a challenge");
    }
    const signature = await account.signMessage({ message: first.challenge });
    return await confirm(action, { code, signature });
  }

  beforeAll(async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", SERVER_SECRET);
    queryClient = postgres(DATABASE_URL);
    seedDb = drizzle(queryClient);
    await cleanup();
    const now = new Date();
    await seedDb.insert(users).values([
      {
        id: WALLET_USER,
        email: WALLET_EMAIL,
        emailVerified: true,
        twoFactorEnabled: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: NO_TOTP_USER,
        email: `${PREFIX}nototp@wallet.keeperhub.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await seedDb.insert(walletAddress).values([
      { userId: WALLET_USER, address: account.address, chainId: 1 },
      {
        userId: NO_TOTP_USER,
        address: `0x${"22".repeat(20)}`,
        chainId: 1,
      },
    ]);
    encryptedSecret = await symmetricEncrypt({
      key: SERVER_SECRET,
      data: TOTP_SECRET,
    });
    await seedDb.insert(twoFactor).values({
      id: `${PREFIX}tf`,
      userId: WALLET_USER,
      secret: encryptedSecret,
    });
  });

  beforeEach(async () => {
    await queryClient`UPDATE two_factor SET last_step_up_step = NULL WHERE user_id = ${WALLET_USER}`;
    resetDualFactor(WALLET_USER, STEP_UP_ACTIONS.walletCreate);
    resetDualFactor(WALLET_USER, STEP_UP_ACTIONS.walletWithdraw);
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
    vi.unstubAllEnvs();
  });

  it("asks for a signature over a challenge that names the details", async () => {
    const first = await confirm(STEP_UP_ACTIONS.walletCreate, {
      code: totpNow(),
    });
    expect(first).toMatchObject({
      ok: false,
      code: "signature_required",
      required: ["wallet", "totp"],
    });
    expect(first.ok || first.challenge?.split("\n")).toEqual(
      expect.arrayContaining(DETAILS)
    );
  });

  it("accepts the signed details with a fresh code, then refuses the same code", async () => {
    const code = totpNow();
    expect(await signedConfirm(STEP_UP_ACTIONS.walletCreate, code)).toEqual({
      ok: true,
    });
    expect(
      await signedConfirm(STEP_UP_ACTIONS.walletCreate, code)
    ).toMatchObject({
      ok: false,
      code: "mfa_code_invalid",
      error: expect.stringContaining("already used"),
    });
  });

  it("refuses a code another step-up already used", async () => {
    const code = totpNow();
    const withdraw = await signedConfirm(STEP_UP_ACTIONS.walletWithdraw, code);
    expect(withdraw.ok).toBe(true);
    expect(
      await signedConfirm(STEP_UP_ACTIONS.walletCreate, code)
    ).toMatchObject({ ok: false, code: "mfa_code_invalid" });
  });

  it("lets other actions reuse a code, as before", async () => {
    const code = totpNow();
    expect(await signedConfirm(STEP_UP_ACTIONS.walletWithdraw, code)).toEqual({
      ok: true,
    });
    expect(await signedConfirm(STEP_UP_ACTIONS.walletWithdraw, code)).toEqual({
      ok: true,
    });
  });

  it.each([
    [
      "a strict or new-country sign-in",
      (code: string) =>
        acceptSignInTotp({
          userId: WALLET_USER,
          secret: encryptedSecret,
          code,
          serverSecret: SERVER_SECRET,
        }),
    ],
    [
      "the stock sign-in",
      (code: string) => recordAcceptedTotp(WALLET_USER, code, SERVER_SECRET),
    ],
  ])("refuses a code %s already used", async (_name, signIn) => {
    const code = totpNow();
    await signIn(code);
    expect(
      await signedConfirm(STEP_UP_ACTIONS.walletCreate, code)
    ).toMatchObject({ ok: false, code: "mfa_code_invalid" });
  });

  it("refuses a signature over other details", async () => {
    const result = await signedConfirm(
      STEP_UP_ACTIONS.walletCreate,
      totpNow(),
      ["Organization: Acme", "New wallet: Attacker"]
    );
    expect(result).toMatchObject({
      ok: false,
      code: "wallet_signature_invalid",
    });
  });

  it("sends a wallet account without an authenticator to set one up", async () => {
    const result = await requireStepUp({
      userId: NO_TOTP_USER,
      email: `${PREFIX}nototp@wallet.keeperhub.com`,
      action: STEP_UP_ACTIONS.walletCreate,
      headers: new Headers(),
      details: DETAILS,
    });
    expect(result).toMatchObject({
      ok: false,
      status: 403,
      code: "mfa_not_enrolled",
    });
  });
});
