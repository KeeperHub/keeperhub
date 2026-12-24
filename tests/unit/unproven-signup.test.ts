import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { emailOTP } from "better-auth/plugins";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

// The hook writes through drizzle; the real library reads the same rows.
const store = vi.hoisted(() => ({
  user: [] as Record<string, unknown>[],
  session: [] as Record<string, unknown>[],
  account: [] as Record<string, unknown>[],
  verification: [] as Record<string, unknown>[],
  twoFactor: [] as Record<string, unknown>[],
  apiKeys: [] as Record<string, unknown>[],
  mcpOauthRefreshTokens: [] as Record<string, unknown>[],
  mcpOauthAuthCodes: [] as Record<string, unknown>[],
  deviceCode: [] as Record<string, unknown>[],
}));

vi.mock("drizzle-orm", () => ({
  eq: (_column: unknown, value: unknown) => value,
}));
vi.mock("@/lib/db/schema", () => ({
  accounts: { table: "account", userId: "userId" },
  sessions: { table: "session", userId: "userId" },
  twoFactor: { table: "twoFactor", userId: "userId" },
  apiKeys: { table: "apiKeys", userId: "userId" },
  mcpOauthRefreshTokens: { table: "mcpOauthRefreshTokens", userId: "userId" },
  mcpOauthAuthCodes: { table: "mcpOauthAuthCodes", userId: "userId" },
  deviceCode: { table: "deviceCode", userId: "userId" },
  users: { table: "user", id: "id" },
}));
vi.mock("@/lib/db", () => {
  type Table = { table: keyof typeof store };
  const tx = {
    delete: ({ table }: Table) => ({
      where: (userId: unknown) => {
        store[table] = store[table].filter((row) => row.userId !== userId);
        return Promise.resolve();
      },
    }),
    update: ({ table }: Table) => ({
      set: (changes: Record<string, unknown>) => ({
        where: (id: unknown) => {
          for (const row of store[table].filter((r) => r.id === id)) {
            Object.assign(row, changes);
          }
          return Promise.resolve();
        },
      }),
    }),
    insert: ({ table }: Table) => ({
      values: (row: Record<string, unknown>) => {
        store[table].push(row);
        return Promise.resolve();
      },
    }),
  };
  return {
    db: { transaction: (run: (t: typeof tx) => Promise<void>) => run(tx) },
  };
});

import {
  dropUnprovenSignInMethods,
  withProvenPassword,
} from "@/lib/auth/unproven-signup";
import { hashPassword } from "@/lib/password";

const EMAIL = "ada@example.com";
const STRANGER = "stranger-pass-1";
const OWNER = "owner-pass-1";

let code = "";
const auth = betterAuth({
  baseURL: "http://localhost:3000",
  secret: "a-test-secret-of-at-least-32-characters",
  database: (options: Parameters<ReturnType<typeof memoryAdapter>>[0]) =>
    memoryAdapter(store as unknown as Record<string, Row[]>)(options),
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    // As in lib/auth.ts, whose own hook has its own test.
    onExistingUserSignUp: ({ user }) =>
      user.emailVerified ? Promise.resolve() : sendCode(),
  },
  emailVerification: { beforeEmailVerification: dropUnprovenSignInMethods },
  plugins: [
    emailOTP({
      sendVerificationOTP: ({ otp }) => {
        code = otp;
        return Promise.resolve();
      },
    }),
  ],
});

async function signUp(password: string): Promise<void> {
  await auth.api.signUpEmail({ body: { email: EMAIL, password, name: "Ada" } });
}

async function signInStatus(password: string): Promise<number> {
  const response = await auth.api.signInEmail({
    body: { email: EMAIL, password },
    asResponse: true,
  });
  return response.status;
}

async function sendCode(): Promise<void> {
  await auth.api.sendVerificationOTP({
    body: { email: EMAIL, type: "email-verification" },
  });
}

async function verifyWith(password: string, otp = code): Promise<void> {
  await withProvenPassword(await hashPassword(password), () =>
    auth.api.verifyEmailOTP({ body: { email: EMAIL, otp } })
  );
}

describe("first proof of an email address", () => {
  beforeEach(() => {
    store.user = [];
    store.session = [];
    store.account = [];
    store.verification = [];
    store.twoFactor = [];
    store.apiKeys = [];
    store.mcpOauthRefreshTokens = [];
    store.mcpOauthAuthCodes = [];
    store.deviceCode = [];
    code = "";
  });

  it("drops the password a stranger set and keeps the one typed with the code", async () => {
    await signUp(STRANGER);
    await signUp(OWNER);
    await sendCode();
    await verifyWith(OWNER);

    expect(await signInStatus(STRANGER)).toBe(401);
    expect(await signInStatus(OWNER)).toBe(200);
  });

  it("leaves an ordinary sign-up working", async () => {
    await signUp(OWNER);
    await sendCode();
    await verifyWith(OWNER);

    expect(await signInStatus(OWNER)).toBe(200);
    expect(store.account).toHaveLength(1);
  });

  it("drops linked accounts and sessions from before the proof", async () => {
    await signUp(STRANGER);
    const userId = store.user[0].id;
    store.account.push({ id: "linked", userId, providerId: "github" });
    store.session.push({ id: "early", userId });
    store.twoFactor.push({ id: "early", userId });
    store.apiKeys.push({ id: "early", userId });
    store.mcpOauthRefreshTokens.push({ id: "early", userId });
    store.mcpOauthAuthCodes.push({ id: "early", userId });
    store.deviceCode.push({ id: "early", userId });
    store.user[0].twoFactorEnabled = true;
    await sendCode();
    await verifyWith(OWNER);

    expect(store.account.map((row) => row.providerId)).toEqual(["credential"]);
    expect(store.session).toEqual([]);
    expect(store.twoFactor).toEqual([]);
    expect(store.apiKeys).toEqual([]);
    expect(store.mcpOauthRefreshTokens).toEqual([]);
    expect(store.mcpOauthAuthCodes).toEqual([]);
    expect(store.deviceCode).toEqual([]);
    expect(store.user[0].twoFactorEnabled).toBe(false);
  });

  it("lets the owner in by email after a provider sign-in was refused", async () => {
    // What the refused sign-in leaves behind.
    const now = new Date();
    store.user.push({
      id: "user-1",
      email: EMAIL,
      emailVerified: false,
      name: "Ada",
      createdAt: now,
      updatedAt: now,
    });
    store.account.push({
      id: "linked",
      userId: "user-1",
      providerId: "github",
      accountId: "7",
    });

    await signUp(OWNER);
    await verifyWith(OWNER);

    expect(await signInStatus(OWNER)).toBe(200);
    expect(store.user).toHaveLength(1);
    expect(store.account.map((row) => row.providerId)).toEqual(["credential"]);
  });

  it("leaves no password when a code is confirmed without one", async () => {
    await signUp(STRANGER);
    await sendCode();
    await auth.api.verifyEmailOTP({ body: { email: EMAIL, otp: code } });

    expect(await signInStatus(STRANGER)).toBe(401);
    expect(store.account).toEqual([]);
  });

  it("changes nothing on a wrong code", async () => {
    await signUp(STRANGER);
    await sendCode();
    const before = [...store.account];
    await expect(
      verifyWith(OWNER, code === "000000" ? "111111" : "000000")
    ).rejects.toThrow();

    expect(store.account).toEqual(before);
    expect(store.user[0].emailVerified).toBe(false);
  });

  it("never replaces the password of an address that is already verified", async () => {
    await signUp(OWNER);
    await sendCode();
    await verifyWith(OWNER);
    await sendCode();
    await verifyWith("another-pass-1");

    expect(await signInStatus(OWNER)).toBe(200);
    expect(await signInStatus("another-pass-1")).toBe(401);
  });
});
