import "dotenv/config";
import { sql as drizzleSql } from "drizzle-orm";
import postgres from "postgres";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertTestDatabase } from "../utils/assert-test-database";

vi.mock("server-only", () => ({}));
vi.mock("ioredis", () => ({ Redis: class {} }));
// tests/setup.ts mocks both; this suite needs the real connections.
vi.unmock("@/lib/db");
vi.unmock("@/lib/db/auth-db");
// Nothing here may leave the machine.
vi.mock("@/lib/email", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? vi.fn(async () => true) : value,
    ])
  );
});

import { handleOAuthUserInfo } from "better-auth/oauth2";
import { getOrgAdapter } from "better-auth/plugins/organization";
import { auth } from "@/lib/auth";
import { markSignUp } from "@/lib/auth/sign-up-gate";
import { hashSessionToken } from "@/lib/auth-session-token-hash";
import { db } from "@/lib/db";
import { authDb } from "@/lib/db/auth-db";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test-auth-tx-";
const DOMAIN = "auth-tx.test";
const BASE = "http://localhost:3000";
const WALLET = privateKeyToAccount(`0x${"5e".repeat(32)}`);
const RAW_TOKEN = "raw-token-of-a-session-made-in-a-transaction";
// More than either pool has connections.
const AT_ONCE = 24;
const BLOCKER = "test_auth_tx_blocker";

describe("Better Auth transactions", () => {
  let sql: ReturnType<typeof postgres>;

  async function cleanup(): Promise<void> {
    await sql`DROP TABLE IF EXISTS ${sql(BLOCKER)}`;
    const people = sql`SELECT id FROM users WHERE email LIKE ${`%@${DOMAIN}`} OR lower(email) LIKE ${`${WALLET.address.toLowerCase()}%`}`;
    const orgs = sql`SELECT organization_id FROM member WHERE user_id IN (${people})`;
    const ids = (await orgs).map((row) => row.organization_id as string);
    await sql`UPDATE sessions SET active_organization_id = NULL WHERE user_id IN (${people})`;
    // The audit log is append-only; this role skips its guard, here only.
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`DELETE FROM security_audit_log WHERE organization_id = ANY(${ids}) OR actor_user_id IN (${people})`;
    });
    await sql`DELETE FROM workflows WHERE organization_id = ANY(${ids})`;
    await sql`DELETE FROM organization WHERE id = ANY(${ids}) OR slug LIKE ${`${PREFIX}%`}`;
    await sql`DELETE FROM sessions WHERE user_id IN (${people})`;
    await sql`DELETE FROM accounts WHERE user_id IN (${people})`;
    await sql`DELETE FROM users WHERE id IN (${people})`;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    sql = postgres(DATABASE_URL, { max: 2, onnotice: () => undefined });
    await cleanup();
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await sql.end();
  }, 60_000);

  const emailOf = (name: string) => `${name}@${DOMAIN}`;

  async function signUp(name: string): Promise<string> {
    await auth.api.signUpEmail({
      body: { email: emailOf(name), password: "Password-123!", name },
    });
    const [user] =
      await sql`SELECT id FROM users WHERE email = ${emailOf(name)}`;
    return user.id;
  }

  /** Signs in as a user whose email is confirmed, and returns the cookie. */
  async function signIn(name: string): Promise<Headers> {
    await sql`UPDATE users SET email_verified = true WHERE email = ${emailOf(name)}`;
    const response = await auth.api.signInEmail({
      body: { email: emailOf(name), password: "Password-123!" },
      asResponse: true,
    });
    const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
    return new Headers({ cookie, origin: BASE });
  }

  async function newOrg(headers: Headers, slug: string): Promise<string> {
    const org = await auth.api.createOrganization({
      headers,
      body: { name: slug, slug: `${PREFIX}${slug}` },
    });
    return org?.id ?? "";
  }

  it("lets more sign-ups at once finish than there are connections", async () => {
    const names = Array.from({ length: AT_ONCE }, (_, n) => `crowd${n}`);
    const ids = await Promise.all(names.map(signUp));
    expect(new Set(ids).size).toBe(AT_ONCE);
    const [counts] = await sql`
      SELECT (SELECT count(*)::int FROM accounts WHERE user_id = ANY(${ids})) AS accounts,
             (SELECT count(*)::int FROM member WHERE user_id = ANY(${ids}) AND role = 'owner') AS owners`;
    expect(counts).toEqual({ accounts: AT_ONCE, owners: AT_ONCE });
  }, 30_000);

  it("undoes every step when the last one fails", async () => {
    const userId = await signUp("undone");
    const organizationId = await newOrg(await signIn("undone"), "undone");
    await sql`INSERT INTO invitation (id, organization_id, email, role, status, expires_at, inviter_id)
      VALUES (${`${PREFIX}inv`}, ${organizationId}, ${emailOf("guest")}, 'member', 'pending', now() + interval '1 day', ${userId})`;
    // A table of this test's own makes the last step fail.
    await sql`CREATE TABLE ${sql(BLOCKER)} (organization_id text REFERENCES organization (id))`;
    await sql`INSERT INTO ${sql(BLOCKER)} VALUES (${organizationId})`;

    const context = (await auth.$context) as unknown as Parameters<
      typeof getOrgAdapter
    >[0];
    await expect(
      getOrgAdapter(context).deleteOrganization(organizationId)
    ).rejects.toThrow();
    await sql`DROP TABLE ${sql(BLOCKER)}`;

    const [left] = await sql`
      SELECT (SELECT count(*)::int FROM member WHERE organization_id = ${organizationId}) AS members,
             (SELECT count(*)::int FROM invitation WHERE organization_id = ${organizationId}) AS invitations`;
    expect(left).toEqual({ members: 1, invitations: 1 });
  });

  it("stores the hash of a session made inside a transaction, which then works", async () => {
    const userId = await signUp("inside");
    const { adapter } = await auth.$context;
    const created = await adapter.transaction((trx) =>
      trx.create<Record<string, unknown>, { token: string }>({
        model: "session",
        data: {
          token: RAW_TOKEN,
          userId,
          expiresAt: new Date(Date.now() + 60_000),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      })
    );
    expect(created.token).toBe(RAW_TOKEN);
    const rows =
      await sql`SELECT token FROM sessions WHERE user_id = ${userId}`;
    expect(rows.map((row) => row.token)).toEqual([hashSessionToken(RAW_TOKEN)]);
    const session = await auth.api.getSession({
      headers: await bearerCookie(RAW_TOKEN),
    });
    expect(session?.user.id).toBe(userId);
  });

  async function bearerCookie(token: string): Promise<Headers> {
    const { signSessionCookieValue } = await import(
      "@/lib/auth-session-token-hash"
    );
    const { authCookies, secret } = await auth.$context;
    const value = encodeURIComponent(signSessionCookieValue(token, secret));
    return new Headers({ cookie: `${authCookies.sessionToken.name}=${value}` });
  }

  it("creates, joins and leaves an organization as before", async () => {
    await signUp("owner");
    const guestId = await signUp("joiner");
    const owner = await signIn("owner");
    const organizationId = await newOrg(owner, "joined");
    const [plan] = await sql`
      SELECT plan FROM organization_subscriptions WHERE organization_id = ${organizationId}`;
    expect(plan.plan).toBe("free");

    const invitation = await auth.api.createInvitation({
      headers: owner,
      body: { organizationId, email: emailOf("joiner"), role: "member" },
    });
    const guest = await signIn("joiner");
    await auth.api.acceptInvitation({
      headers: guest,
      body: { invitationId: invitation.id },
    });
    // Set inside the transaction, by the session's raw token.
    const session = await auth.api.getSession({ headers: guest });
    expect(session?.session).toMatchObject({
      activeOrganizationId: organizationId,
    });

    await auth.api.removeMember({
      headers: owner,
      body: { organizationId, memberIdOrEmail: emailOf("joiner") },
    });
    const left = await sql`
      SELECT 1 FROM member WHERE organization_id = ${organizationId} AND user_id = ${guestId}`;
    expect(left).toHaveLength(0);
  });

  it("signs a new wallet in", async () => {
    const { nonce } = await auth.api.getSiweNonce({ body: {} });
    const host = new URL(auth.options.baseURL).host;
    const message = createSiweMessage({
      address: WALLET.address,
      chainId: 1,
      domain: host,
      nonce,
      uri: `http://${host}`,
      version: "1",
    });
    // Through the handler, because the path decides who may use a wallet email.
    const response = await auth.handler(
      new Request(`${auth.options.baseURL}/api/auth/siwe/verify`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: auth.options.baseURL,
        },
        body: JSON.stringify({
          message,
          signature: await WALLET.signMessage({ message }),
        }),
      })
    );
    const result = await response.json();
    expect(result.success).toBe(true);
    const [row] = await sql`
      SELECT (SELECT count(*)::int FROM accounts a WHERE a.user_id = ${result.user.id}) AS accounts,
             (SELECT count(*)::int FROM member m WHERE m.user_id = ${result.user.id}) AS members`;
    expect(row).toEqual({ accounts: 1, members: 1 });
  });

  it("signs a new OAuth user up, or leaves nothing behind", async () => {
    // What the callback runs once the provider has answered.
    const context = await auth.$context;
    const arrive = (name: string, providerId: string) =>
      handleOAuthUserInfo(
        { context, headers: new Headers() } as unknown as Parameters<
          typeof handleOAuthUserInfo
        >[0],
        {
          userInfo: {
            id: `${PREFIX}${name}`,
            email: emailOf(name),
            name,
            emailVerified: true,
          },
          account: { providerId, accountId: `${PREFIX}${name}` },
          source: { method: "oauth", providerId: "github" },
        } as Parameters<typeof handleOAuthUserInfo>[1]
      );
    const { data } = await arrive("oauth", "github");
    const userId = data?.user.id ?? "";
    expect(data?.session.userId).toBe(userId);
    const [row] = await sql`
      SELECT (SELECT count(*)::int FROM accounts WHERE user_id = ${userId}) AS accounts,
             (SELECT count(*)::int FROM member WHERE user_id = ${userId}) AS members`;
    expect(row).toEqual({ accounts: 1, members: 1 });

    // The second step fails, so the first is undone.
    const failed = await arrive("half", null as unknown as string);
    expect(failed.error).toBe("unable to create user");
    const half =
      await sql`SELECT 1 FROM users WHERE email = ${emailOf("half")}`;
    expect(half).toHaveLength(0);
  });

  it("leaves connections free for codes while many sign up", async () => {
    let open = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: AT_ONCE }, () =>
        markSignUp(new Request(`${BASE}/api/auth/sign-up/email`), () =>
          authDb.transaction(async () => {
            open += 1;
            most = Math.max(most, open);
            await new Promise((resolve) => setTimeout(resolve, 5));
            open -= 1;
          })
        )
      )
    );
    expect(most).toBe(3);
  });

  it("stops a statement that runs too long, as the app's own pool does", async () => {
    const [row] = await authDb.transaction((tx) =>
      tx.execute(drizzleSql`SHOW statement_timeout`)
    );
    const [app] = await db.execute(drizzleSql`SHOW statement_timeout`);
    expect(row.statement_timeout).not.toBe("0");
    expect(row).toEqual(app);
  });
});
