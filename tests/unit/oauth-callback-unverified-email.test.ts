import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const ORIGIN = "http://localhost:3000";
const SECRET = vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = "a-test-secret-of-at-least-32-characters";
  return process.env.BETTER_AUTH_SECRET;
});

type Row = Record<string, unknown>;
type Column = { table: string; column: string };
const store = vi.hoisted(
  () =>
    ({ user: [], session: [], account: [], verification: [] }) as Record<
      string,
      Row[]
    >
);
const holder = vi.hoisted(() => ({
  handler: undefined as undefined | ((req: Request) => Promise<Response>),
}));

vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  eq: (column: Column, value: unknown) => ({ ...column, value }),
}));
vi.mock("@/lib/db/schema", () => {
  const table = (name: string, columns: string[]) =>
    Object.fromEntries([
      ["table", name],
      ...columns.map((column) => [column, { table: name, column }]),
    ]);
  return {
    sessions: table("session", ["id", "userId", "token"]),
    users: table("user", ["id", "email", "emailVerified", "twoFactorEnabled"]),
  };
});
vi.mock("@/lib/db", () => {
  type Where = Column & { value: unknown };
  const matches = ({ table, column, value }: Where) =>
    store[table].filter((row) => row[column] === value);
  return {
    db: {
      select: (columns: Record<string, Column>) => ({
        from: () => ({
          where: (where: Where) => ({
            limit: () =>
              Promise.resolve(
                matches(where).map((row) =>
                  Object.fromEntries(
                    Object.entries(columns).map(([key, { column }]) => [
                      key,
                      row[column],
                    ])
                  )
                )
              ),
          }),
        }),
      }),
      delete: () => ({
        where: (where: Where) => {
          const gone = matches(where);
          store[where.table] = store[where.table].filter(
            (row) => !gone.includes(row)
          );
          return Promise.resolve();
        },
      }),
    },
  };
});
vi.mock("@/lib/auth", () => ({
  auth: { handler: (req: Request) => holder.handler?.(req) },
}));
vi.mock("@/lib/auth-session-token-hash", () => ({
  hashSessionToken: (token: string) => token,
}));
vi.mock("@/lib/security/audit-log", () => ({ buildAuditMetadata: vi.fn() }));
vi.mock("@/lib/organization-api-key", () => ({
  issueCliDeviceApiKey: vi.fn(),
}));
vi.mock("@/lib/org/keeps-owner", () => ({
  withKeepsOwnerReply: (run: () => unknown) => run(),
}));
vi.mock("@/lib/security/org-role", () => ({ getOrgRole: vi.fn() }));

import { GET } from "@/app/api/auth/[...all]/route";

/** Sign in with GitHub, which says whether the address is confirmed. */
async function signInWithGithub(verified: boolean): Promise<Response> {
  const answers: Record<string, unknown> = {
    "https://github.com/login/oauth/access_token": {
      access_token: "t",
      token_type: "bearer",
      scope: "user:email",
    },
    "https://api.github.com/user/emails": [
      { email: "ada@example.com", primary: true, verified },
    ],
    "https://api.github.com/user": { id: 7, login: "ada", name: "Ada" },
  };
  vi.stubGlobal("fetch", (input: RequestInfo | URL) =>
    Promise.resolve(
      Response.json(
        answers[String(input instanceof Request ? input.url : input)]
      )
    )
  );
  const auth = betterAuth({
    baseURL: ORIGIN,
    secret: SECRET,
    database: memoryAdapter(store),
    socialProviders: { github: { clientId: "x", clientSecret: "y" } },
  });
  holder.handler = auth.handler;
  const start = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ provider: "github", callbackURL: "/" }),
    })
  );
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  const cookie = start.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  return GET(
    new Request(`${ORIGIN}/api/auth/callback/github?code=c&state=${state}`, {
      headers: { cookie },
    })
  );
}

const locationOf = (response: Response): string => {
  const url = new URL(response.headers.get("location") ?? "");
  return url.pathname + url.search;
};
const hasPendingCookie = (response: Response): boolean =>
  response.headers
    .getSetCookie()
    .some((value) => value.startsWith("pending_signup_mfa="));

describe("sign-in through a provider", () => {
  beforeEach(() => {
    for (const table of Object.keys(store)) {
      store[table] = [];
    }
  });

  it("gives no session and no cookie for an address nobody confirmed", async () => {
    const response = await signInWithGithub(false);

    expect(store.user).toHaveLength(1);
    expect(store.session).toEqual([]);
    expect(hasPendingCookie(response)).toBe(false);
    expect(locationOf(response)).toBe("/welcome?notice=email-unverified");
    expect(
      response.headers
        .getSetCookie()
        .some((value) => /session_token=;.*Max-Age=0/i.test(value))
    ).toBe(true);
  });

  it("lets the same person in once they confirmed the address there", async () => {
    await signInWithGithub(false);
    const response = await signInWithGithub(true);

    expect(store.user).toHaveLength(1);
    expect(hasPendingCookie(response)).toBe(true);
    expect(locationOf(response)).toMatch(/^\/enroll-mfa/);
  });

  it("still asks an account with two-factor for its code", async () => {
    await signInWithGithub(false);
    store.user[0].twoFactorEnabled = true;

    expect(locationOf(await signInWithGithub(false))).toMatch(/^\/verify-mfa/);
  });

  it("goes on to two-factor setup when the address is confirmed", async () => {
    const response = await signInWithGithub(true);

    expect(store.session).toEqual([]);
    expect(hasPendingCookie(response)).toBe(true);
    expect(locationOf(response)).toMatch(/^\/enroll-mfa/);
  });
});
