import "dotenv/config";
import { symmetricEncrypt } from "better-auth/crypto";
import { count, eq, like } from "drizzle-orm";
import postgres from "postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts mocks @/lib/db; this suite needs the real database.
vi.unmock("@/lib/db");

const m = vi.hoisted(() => ({
  getSession: vi.fn(),
  signInEmail: vi.fn(),
  verifyTOTP: vi.fn(),
  assessCountryTrust: vi.fn(),
  recordAuditEvent: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: m.getSession,
      signInEmail: m.signInEmail,
      verifyTOTP: m.verifyTOTP,
    },
  },
}));
vi.mock("@/lib/email", () => ({
  sendOAuthPasswordResetEmail: vi.fn(),
  sendVerificationOTP: vi.fn(() => Promise.resolve(true)),
}));
vi.mock("@/lib/security/login-risk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/login-risk")>()),
  assessCountryTrust: m.assessCountryTrust,
  buildRiskFlagsJsonForIp: vi.fn(() => Promise.resolve("{}")),
}));
vi.mock("@/lib/security/device-trust", () => ({
  resolveSigninDevice: vi.fn(() => Promise.resolve(null)),
}));
vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: vi.fn(() => ({})),
  recordAuditEvent: m.recordAuditEvent,
}));
vi.mock("@/lib/mfa/dual-factor", () => ({
  requireDualFactor: vi.fn(() => Promise.resolve({ ok: true })),
  dualFactorErrorResponse: vi.fn(),
}));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  auditFromAuth: vi.fn(),
  getDualAuthContext: vi.fn(),
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWallet: vi.fn(),
}));

import { POST as signIn } from "@/app/api/auth/strict-signin/route";
import { POST as resetPassword } from "@/app/api/user/forgot-password/route";
import { PATCH as updateUser } from "@/app/api/user/route";
import { POST as addStepUpEmail } from "@/app/api/user/step-up/email/route";
import { POST as verifyIp } from "@/app/api/user/verify-ip/route";
import { CREDENTIAL_ACCOUNT_ISSUER } from "@/lib/auth/account-issuer";
import { hashSessionToken } from "@/lib/auth-session-token-hash";
import { db } from "@/lib/db";
import {
  accounts,
  sessions,
  twoFactor,
  users,
  verifications,
} from "@/lib/db/schema";
import { resetDualFactorRateLimitState } from "@/lib/mfa/dual-factor-rate-limit";
import { hashPassword, verifyPassword } from "@/lib/password";
import {
  encodePendingIpCookie,
  pendingIpCookieName,
} from "@/lib/pending-ip-cookie";
import { totpCode } from "../utils/totp";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const SECRET = "test-better-auth-secret-0123456789abcdef";
const TOTP_SECRET = "test-totp-secret-value";
const PREFIX = `test_code_once_${Date.now().toString(36)}_`;
const CODE = "123456";
const PASSWORD = "old-password-1";
const IP = "203.0.113.10";
const WAIT_MS = 5000;

let seq = 0;
let userId = "";
let email = "";
let locker: ReturnType<typeof postgres>;

const encrypt = (data: string): Promise<string> =>
  symmetricEncrypt({ key: SECRET, data });

async function addCode(identifier: string, value: string): Promise<string> {
  seq += 1;
  const id = `${PREFIX}code${seq}`;
  await db.insert(verifications).values({
    id,
    identifier,
    value,
    expiresAt: new Date(Date.now() + 300_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
}

async function codeLeft(id: string): Promise<boolean> {
  const rows = await db
    .select({ id: verifications.id })
    .from(verifications)
    .where(eq(verifications.id, id));
  return rows.length > 0;
}

async function sessionCount(): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(sessions)
    .where(eq(sessions.userId, userId));
  return row.total;
}

async function untilBothWait(): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const [row] = await locker`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row.waiting >= 2) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the two requests did not meet at the code");
}

// Holds the code's row until both requests have read it and want to use it.
async function sendTwice(
  codeId: string,
  send: (nth: number) => Promise<Response>
): Promise<{ won: Response; lost: Response; winner: number }> {
  let both: Promise<Response[]> = Promise.resolve([]);
  await locker.begin(async (tx) => {
    await tx`SELECT id FROM verifications WHERE id = ${codeId} FOR UPDATE`;
    both = Promise.all([send(0), send(1)]);
    await untilBothWait();
  });
  const responses = await both;
  expect(responses.filter((response) => response.ok)).toHaveLength(1);
  const winner = responses.findIndex((response) => response.ok);
  return { won: responses[winner], lost: responses[1 - winner], winner };
}

function request(path: string, body: unknown, cookie?: string): Request {
  return new Request(`http://localhost${path}`, {
    method: path === "/api/user" ? "PATCH" : "POST",
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe.skipIf(SKIP)("an emailed code works once (db-backed)", () => {
  beforeAll(() => {
    locker = postgres(process.env.DATABASE_URL ?? "", { max: 2 });
  });

  afterAll(async () => {
    await locker.end();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    resetDualFactorRateLimitState();
    seq += 1;
    userId = `${PREFIX}user${seq}`;
    email = `${userId}@example.test`;
    const now = new Date();
    await db.insert(users).values({
      id: userId,
      email,
      emailVerified: true,
      twoFactorEnabled: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(accounts).values({
      id: `${userId}_account`,
      accountId: userId,
      providerId: "credential",
      issuer: CREDENTIAL_ACCOUNT_ISSUER,
      userId,
      password: await hashPassword(PASSWORD),
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(twoFactor).values({
      id: `${userId}_totp`,
      userId,
      secret: await encrypt(TOTP_SECRET),
    });

    m.getSession.mockResolvedValue({ user: { id: userId, email } });
    m.assessCountryTrust.mockResolvedValue({ trusted: true, country: null });
    m.signInEmail.mockResolvedValue({
      headers: new Headers({
        "set-cookie": "better-auth.two_factor=x; Path=/",
      }),
    });
    m.verifyTOTP.mockImplementation(async () => {
      seq += 1;
      const token = `${PREFIX}token${seq}`;
      await db.insert(sessions).values({
        id: `${PREFIX}session${seq}`,
        userId,
        token: hashSessionToken(token),
        requiresMfa: true,
        expiresAt: new Date(Date.now() + 300_000),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      return {
        headers: new Headers({
          "set-cookie": `better-auth.session_token=${token}.sig; Path=/`,
        }),
      };
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.delete(verifications).where(like(verifications.id, `${PREFIX}%`));
    await db.delete(sessions).where(eq(sessions.userId, userId));
    await db.delete(accounts).where(eq(accounts.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
  });

  describe("sign-in", () => {
    const addSignInCode = async (): Promise<string> =>
      addCode(`sign-in-otp-${email}`, `${await encrypt(CODE)}:0`);
    const send = (authenticator = totpCode(TOTP_SECRET)): Promise<Response> =>
      signIn(
        request("/api/auth/strict-signin", {
          email,
          password: PASSWORD,
          emailOtp: CODE,
          totpCode: authenticator,
        })
      );

    it("makes one session for two requests with one code", async () => {
      const { lost } = await sendTwice(await addSignInCode(), () => send());
      expect(lost.status).toBe(401);
      expect(await lost.text()).toContain("invalid_email_otp");
      expect(await sessionCount()).toBe(1);
      expect(m.signInEmail).toHaveBeenCalledTimes(1);
    });

    it("hands one request over to the new-IP check", async () => {
      m.assessCountryTrust.mockResolvedValue({
        trusted: false,
        country: "FR",
        ip: IP,
      });
      const { won, lost } = await sendTwice(await addSignInCode(), () =>
        send()
      );
      expect(await won.json()).toMatchObject({ redirect: "/verify-ip" });
      expect(lost.status).toBe(401);
      expect(lost.headers.get("set-cookie")).toBeNull();
      expect(await sessionCount()).toBe(0);
    });

    it("keeps the code when the authenticator code is wrong", async () => {
      const id = await addSignInCode();
      const wrong = totpCode(TOTP_SECRET) === "000000" ? "111111" : "000000";
      expect((await send(wrong)).status).toBe(401);
      expect(await codeLeft(id)).toBe(true);
      expect((await send()).status).toBe(200);
    });

    it("makes no session when the code cannot be used up", async () => {
      await addSignInCode();
      const spy = vi.spyOn(db, "delete").mockImplementationOnce(() => {
        throw new Error("down");
      });
      const response = await send();
      spy.mockRestore();
      expect(response.status).toBe(500);
      expect(await response.text()).toContain("session_failed");
      expect(m.signInEmail).not.toHaveBeenCalled();
      expect(await sessionCount()).toBe(0);
    });

    it("works with a new code after the session step fails", async () => {
      await addSignInCode();
      m.signInEmail.mockRejectedValueOnce(new Error("down"));
      expect((await send()).status).toBe(500);
      expect(await sessionCount()).toBe(0);
      await addSignInCode();
      expect((await send()).status).toBe(200);
      expect(await sessionCount()).toBe(1);
    });
  });

  describe("new-IP verification", () => {
    const addIpCode = async (): Promise<string> =>
      addCode(`mfa:verify_ip:${userId}`, await encrypt(CODE));
    const send = (country = "FR"): Promise<Response> => {
      const pending = encodePendingIpCookie(
        { userId, email, ip: IP, country, redirect: "/" },
        SECRET
      );
      return verifyIp(
        request(
          "/api/user/verify-ip",
          { code: totpCode(TOTP_SECRET), emailOtp: CODE },
          `${pendingIpCookieName()}=${encodeURIComponent(pending)}`
        )
      );
    };

    it("makes one session for two requests with one code", async () => {
      const { lost } = await sendTwice(await addIpCode(), () => send());
      expect(lost.status).toBe(401);
      expect(await lost.json()).toMatchObject({ code: "email_code_invalid" });
      expect(lost.headers.get("set-cookie")).toBeNull();
      expect(await sessionCount()).toBe(1);
    });

    it("keeps the code when the session cannot be made", async () => {
      const id = await addIpCode();
      // Postgres refuses this character, so the last write fails.
      expect((await send("\u0000")).status).toBe(500);
      expect(await sessionCount()).toBe(0);
      expect(await codeLeft(id)).toBe(true);
      expect((await send()).status).toBe(200);
    });
  });

  it("resets the password once for two requests with one code", async () => {
    const id = await addCode(email, `${await encrypt(CODE)}:0`);
    const passwords = ["new-password-1", "new-password-2"];
    const { lost, winner } = await sendTwice(id, (nth) =>
      resetPassword(
        request("/api/user/forgot-password", {
          action: "reset",
          email,
          otp: CODE,
          newPassword: passwords[nth],
        })
      )
    );
    expect(lost.status).toBe(400);
    expect(await lost.json()).toEqual({
      error: "Invalid or expired verification code",
    });
    const [account] = await db
      .select({ password: accounts.password })
      .from(accounts)
      .where(eq(accounts.userId, userId));
    expect(
      await verifyPassword(passwords[winner], account.password ?? "")
    ).toBe(true);
    expect(m.recordAuditEvent).toHaveBeenCalledTimes(1);
  });

  it("adds a step-up email once for two requests with one code", async () => {
    const stepUpEmail = `${userId}@inbox.test`;
    m.getSession.mockResolvedValue({
      user: { id: userId, email: `${userId}@wallet.keeperhub.com` },
    });
    const id = await addCode(
      `stepupemail:${userId}`,
      await encrypt(`${stepUpEmail}:${CODE}`)
    );
    const { lost } = await sendTwice(id, () =>
      addStepUpEmail(
        request("/api/user/step-up/email", { email: stepUpEmail, code: CODE })
      )
    );
    expect(lost.status).toBe(400);
    expect(await lost.json()).toEqual({ error: "Invalid code." });
    const [user] = await db
      .select({ stepUpEmail: users.stepUpEmail })
      .from(users)
      .where(eq(users.id, userId));
    expect(user.stepUpEmail).toBe(stepUpEmail);
    expect(m.recordAuditEvent).toHaveBeenCalledTimes(1);
  });

  it("changes the email once for two requests with one code", async () => {
    const newEmail = `${userId}@new.test`;
    const id = await addCode(
      `change-email:${userId}`,
      await encrypt(JSON.stringify({ otp: CODE, email: newEmail }))
    );
    const { lost } = await sendTwice(id, () =>
      updateUser(request("/api/user", { email: newEmail, newEmailOtp: CODE }))
    );
    expect(lost.status).toBe(401);
    expect(await lost.json()).toMatchObject({ code: "new_email_code_invalid" });
    const [user] = await db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId));
    expect(user.email).toBe(newEmail);
    expect(m.recordAuditEvent).toHaveBeenCalledTimes(1);
  });
});
