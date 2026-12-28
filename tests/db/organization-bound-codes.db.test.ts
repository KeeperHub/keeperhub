import "dotenv/config";
import { createHmac } from "node:crypto";
import { symmetricEncrypt } from "better-auth/crypto";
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
import { assertTestDatabase } from "../utils/assert-test-database";

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");
const { sendVerificationOTP } = vi.hoisted(() => ({
  sendVerificationOTP: vi.fn(),
}));
vi.mock("@/lib/email", () => ({ sendVerificationOTP }));

import { resetDualFactorRateLimitState } from "@/lib/mfa/dual-factor-rate-limit";
import {
  ORGANIZATION_BOUND_ACTIONS,
  STEP_UP_ACTIONS,
} from "@/lib/mfa/step-up-policy";
import { authorizeAction } from "@/lib/middleware/authorize-action";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const SERVER_SECRET = "db-test-server-secret-32-bytes-long";
const TOTP_SECRET = "JBSWY3DPEHPK3PXP";
const PREFIX = "test-bound-codes-";
const ORG_A = `${PREFIX}org-a`;
const ORG_B = `${PREFIX}org-b`;
const EMAIL_USER = `${PREFIX}email`;
const WALLET_USER = `${PREFIX}wallet`;
const WALLET = privateKeyToAccount(`0x${"6f".repeat(32)}`);

// The code an authenticator app shows now (same steps as totp-verify.ts).
function authenticatorCode(): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hmac = createHmac("sha1", Buffer.from(TOTP_SECRET, "utf8"))
    .update(counter)
    .digest();
  const offset = hmac[19] & 0xf;
  const value = hmac.readUInt32BE(offset) & 0x7f_ff_ff_ff;
  return (value % 1_000_000).toString().padStart(6, "0");
}

type Factors = { code?: string; emailOtp?: string; signature?: string };
type Answer = { status: number; code?: string; challenge?: string };

describe("codes and signatures bound to one organization", () => {
  let sql: ReturnType<typeof postgres>;

  async function cleanup(): Promise<void> {
    await sql`DELETE FROM verifications WHERE identifier LIKE ${`%${PREFIX}%`}`;
    await sql`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await sql`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    vi.stubEnv("BETTER_AUTH_SECRET", SERVER_SECRET);
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
    await cleanup();
    const secret = await symmetricEncrypt({
      key: SERVER_SECRET,
      data: TOTP_SECRET,
    });
    // One name for both: only the ID tells them apart.
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG_A}, 'Acme', ${ORG_A}, now()), (${ORG_B}, 'Acme', ${ORG_B}, now())`;
    await sql`INSERT INTO users (id, name, email, email_verified, two_factor_enabled, created_at, updated_at) VALUES
      (${EMAIL_USER}, 'Ada', 'ada@bound-codes.test', true, true, now(), now()),
      (${WALLET_USER}, 'Wal', ${`${WALLET.address.toLowerCase()}@wallet.keeperhub.com`}, false, false, now(), now())`;
    await sql`INSERT INTO two_factor (id, user_id, secret) VALUES (${`${PREFIX}2fa`}, ${EMAIL_USER}, ${secret})`;
    await sql`INSERT INTO wallet_address (id, user_id, address, chain_id, is_primary) VALUES (${`${PREFIX}addr`}, ${WALLET_USER}, ${WALLET.address}, 1, true)`;
    // The wallet user is an Admin: one Owner per organization.
    for (const org of [ORG_A, ORG_B]) {
      await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
        (${`${org}-m1`}, ${org}, ${EMAIL_USER}, 'owner', now()),
        (${`${org}-m2`}, ${org}, ${WALLET_USER}, 'admin', now())`;
    }
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await sql.end();
    vi.unstubAllEnvs();
  }, 60_000);

  beforeEach(async () => {
    resetDualFactorRateLimitState();
    sendVerificationOTP.mockReset();
    sendVerificationOTP.mockResolvedValue(true);
    await sql`DELETE FROM verifications WHERE identifier LIKE ${`%${PREFIX}%`}`;
  });

  async function confirm(
    who: "email" | "wallet",
    action: string,
    organizationId: string,
    body: Factors = {}
  ): Promise<Answer> {
    const isWallet = who === "wallet";
    const result = await authorizeAction({
      session: {
        user: {
          id: isWallet ? WALLET_USER : EMAIL_USER,
          email: isWallet
            ? `${WALLET.address.toLowerCase()}@wallet.keeperhub.com`
            : "ada@bound-codes.test",
          name: "Ada",
        },
        session: {},
      },
      action,
      roleFloor: isWallet ? "admin" : "owner",
      organizationId,
      body,
      headers: new Headers(),
    });
    if (result.ok) {
      return { status: 200 };
    }
    return {
      status: result.response.status,
      ...((await result.response.json()) as object),
    };
  }

  const lastEmail = (): { otp: string; confirms?: string } =>
    sendVerificationOTP.mock.lastCall?.[0];

  const bound = [...ORGANIZATION_BOUND_ACTIONS.keys()];

  it("covers deleting, transferring and accepting ownership", () => {
    expect(bound.sort()).toEqual(
      [
        STEP_UP_ACTIONS.orgDelete,
        STEP_UP_ACTIONS.orgOwnershipAccept,
        STEP_UP_ACTIONS.orgOwnershipTransfer,
      ].sort()
    );
  });

  it.each(bound)(
    "%s: a code works once, for its organization",
    async (action) => {
      expect(await confirm("email", action, ORG_A)).toMatchObject({
        status: 401,
        code: "factors_required",
      });
      const { otp, confirms } = lastEmail();
      expect(confirms).toContain(`Acme (${ORG_A})`);
      const factors = { code: authenticatorCode(), emailOtp: otp };

      expect(await confirm("email", action, ORG_B, factors)).toMatchObject({
        status: 401,
        code: "email_code_invalid",
      });
      expect(await confirm("email", action, ORG_A, factors)).toEqual({
        status: 200,
      });
      expect(await confirm("email", action, ORG_A, factors)).toMatchObject({
        code: "email_code_invalid",
      });
    }
  );

  it.each(bound)(
    "%s: a signature counts for its organization",
    async (action) => {
      const asked = await confirm("wallet", action, ORG_A);
      expect(asked.code).toBe("signature_required");
      expect(asked.challenge).toContain(`Acme (${ORG_A})`);
      const signature = await WALLET.signMessage({
        message: asked.challenge ?? "",
      });
      // An open challenge for B must not accept it either.
      await confirm("wallet", action, ORG_B);

      expect(
        await confirm("wallet", action, ORG_B, { signature })
      ).toMatchObject({ status: 401, code: "wallet_signature_invalid" });
      expect(await confirm("wallet", action, ORG_A, { signature })).toEqual({
        status: 200,
      });
    }
  );

  it("binds the emailed code of a wallet account as well", async () => {
    const action = STEP_UP_ACTIONS.orgDelete;
    await sql`UPDATE users SET step_up_email = 'wal@bound-codes.test' WHERE id = ${WALLET_USER}`;
    try {
      const signed = async (org: string, emailOtp: string): Promise<Answer> => {
        const { challenge } = await confirm("wallet", action, org, {
          emailOtp,
        });
        const signature = await WALLET.signMessage({
          message: challenge ?? "",
        });
        return await confirm("wallet", action, org, { emailOtp, signature });
      };
      await confirm("wallet", action, ORG_A);
      const { otp, confirms } = lastEmail();
      expect(confirms).toContain(`Acme (${ORG_A})`);
      expect((await signed(ORG_B, otp)).status).toBe(401);
      expect(await signed(ORG_A, otp)).toEqual({ status: 200 });
      expect((await signed(ORG_A, otp)).status).toBe(401);
    } finally {
      await sql`UPDATE users SET step_up_email = NULL WHERE id = ${WALLET_USER}`;
    }
  });

  it("needs a new signature after a rename", async () => {
    const action = STEP_UP_ACTIONS.orgDelete;
    const { challenge } = await confirm("wallet", action, ORG_A);
    const signature = await WALLET.signMessage({ message: challenge ?? "" });
    await sql`UPDATE organization SET name = 'Renamed' WHERE id = ${ORG_A}`;
    try {
      expect(
        await confirm("wallet", action, ORG_A, { signature })
      ).toMatchObject({ code: "wallet_signature_invalid" });
    } finally {
      await sql`UPDATE organization SET name = 'Acme' WHERE id = ${ORG_A}`;
    }
  });

  it("counts attempts over all organizations together", async () => {
    const action = STEP_UP_ACTIONS.orgDelete;
    const wrong = { code: "000000", emailOtp: "000000" };
    for (let i = 0; i < 10; i++) {
      await confirm("email", action, i % 2 ? ORG_A : ORG_B, wrong);
    }
    expect(await confirm("email", action, ORG_A, wrong)).toMatchObject({
      status: 429,
      code: "rate_limited",
    });
  });

  it("leaves other actions as they were", async () => {
    const action = STEP_UP_ACTIONS.walletWithdraw;
    await confirm("email", action, ORG_A);
    expect(lastEmail().confirms).toBeUndefined();
    const { challenge } = await confirm("wallet", action, ORG_A);
    expect(challenge).toMatch(
      /^KeeperHub action confirmation\n\nAction: wallet_withdraw\nNonce: [0-9a-f]{32}$/
    );
    const rows =
      await sql`SELECT identifier FROM verifications WHERE identifier LIKE ${`%${PREFIX}%`} ORDER BY identifier`;
    expect(rows.map((row) => row.identifier)).toEqual([
      `mfa:${action}:${EMAIL_USER}`,
      `walletstepup:${action}:${WALLET_USER}`,
    ]);
  });
});
