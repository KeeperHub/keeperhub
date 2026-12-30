import "dotenv/config";
import postgres from "postgres";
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
const mocks = vi.hoisted(() => ({
  readContents: vi.fn(),
  sendNoticeEmail: vi.fn(),
  sendOrganizationDeletedEmail: vi.fn(),
  sendVerificationOTP: vi.fn(),
  getSession: vi.fn(),
  alertHighRiskAudit: vi.fn(),
  getSubscriptionDetails: vi.fn(),
}));
vi.mock("@/lib/org/delete-contents", () => ({
  readContents: mocks.readContents,
}));
vi.mock("@/lib/email", () => ({
  sendNoticeEmail: mocks.sendNoticeEmail,
  sendOrganizationDeletedEmail: mocks.sendOrganizationDeletedEmail,
  sendVerificationOTP: mocks.sendVerificationOTP,
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: mocks.getSession } },
}));
vi.mock("@/lib/security/audit-alerts", async (original) => ({
  ...(await original<typeof import("@/lib/security/audit-alerts")>()),
  alertHighRiskAudit: mocks.alertHighRiskAudit,
}));
vi.mock("@/lib/billing/providers", () => ({
  getBillingProvider: () => ({
    getSubscriptionDetails: mocks.getSubscriptionDetails,
  }),
}));
vi.mock("@/lib/security/totp-verify", () => ({
  verifyUserTotp: async (_secret: string, code: string) => code === "111111",
}));

import { POST as SUPPORT } from "@/app/api/admin/orgs/[orgId]/deletion/route";
import {
  GET as LINK,
  POST as LINK_CANCEL,
} from "@/app/api/organization-deletions/[token]/route";
import { GET as NOTICE } from "@/app/api/organizations/[organizationId]/deletion/request/route";
import {
  DELETE,
  GET,
  POST,
} from "@/app/api/organizations/[organizationId]/deletion/route";
import {
  HALTED_BY_DELETE,
  resetOrgCircuitBreaker,
} from "@/lib/execute/org-circuit-breaker";
import { resetDualFactorRateLimitState } from "@/lib/mfa/dual-factor-rate-limit";
import type {
  DeleteContents,
  MoneyItem,
} from "@/lib/org/delete-contents-types";
import { runDeleteRequests } from "@/lib/org/delete-job";
import { cancelLinkLimiter, deleteLimiter } from "@/lib/org/delete-limit";
import {
  cancelToken,
  endDeleteRequest,
  hasOpenDeleteRequest,
} from "@/lib/org/delete-request";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test-del-request-";
const ORG = `${PREFIX}org`;
const OWNER = `${PREFIX}owner`;
const ADMIN = `${PREFIX}admin`;
const SECRET = "kha_test-admin-secret-12345";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const EMPTY: DeleteContents = {
  money: [],
  leftovers: [],
  unreadableNetworks: [],
  switchedOffNetworks: [],
  tooManyTokens: [],
  feesNeeded: [],
  payments: [],
  plan: {
    state: "none",
    periodEnd: null,
    chargesUsageLater: false,
    unreadable: false,
  },
  invoices: [],
  debtForSupport: false,
  owedUsdc: null,
};
const item = (
  verdict: MoneyItem["verdict"],
  raw = "1000",
  tokenAddress?: string
): MoneyItem => ({
  verdict,
  chainId: 1,
  network: "Ethereum",
  place: "wallet",
  address: "0x1",
  symbol: tokenAddress ? "TOK" : "ETH",
  amount: raw,
  raw,
  ...(tokenAddress ? { tokenAddress } : {}),
});
const MONEY: DeleteContents = { ...EMPTY, money: [item("blocks")] };

type Answer = Record<string, unknown> & { status: number };

describe("asking to delete an organization, and the wait before it", () => {
  let sql: ReturnType<typeof postgres>;

  async function cleanup(): Promise<void> {
    const mine = `${PREFIX}%`;
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`DELETE FROM security_audit_log WHERE organization_id LIKE ${mine} OR resource_id LIKE ${mine} OR actor_user_id LIKE ${mine}`;
    });
    await sql`DELETE FROM organization_delete_request WHERE organization_id LIKE ${mine}`;
    await sql`DELETE FROM workflow_executions WHERE id LIKE ${mine}`;
    await sql`DELETE FROM workflows WHERE organization_id LIKE ${mine}`;
    await sql`DELETE FROM mcp_scope_epochs WHERE organization_id LIKE ${mine}`;
    await sql`DELETE FROM organization WHERE id LIKE ${mine}`;
    await sql`DELETE FROM verifications WHERE identifier LIKE ${`%${mine}`}`;
    await sql`DELETE FROM users WHERE id LIKE ${mine}`;
  }

  beforeAll(() => {
    assertTestDatabase(DATABASE_URL);
    sql = postgres(DATABASE_URL, { max: 3, onnotice: () => undefined });
  });

  afterAll(async () => {
    await cleanup();
    await sql.end();
    vi.unstubAllEnvs();
  }, 30_000);

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv("BETTER_AUTH_SECRET", "db-test-server-secret-32-bytes-long");
    vi.stubEnv("KH_ADMIN_SECRET", SECRET);
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "true");
    vi.stubEnv("ORG_DELETE_WAIT_MINUTES", "");
    resetDualFactorRateLimitState();
    deleteLimiter.__reset();
    cancelLinkLimiter.__reset();
    mocks.readContents.mockResolvedValue(EMPTY);
    mocks.sendNoticeEmail.mockResolvedValue(true);
    mocks.sendVerificationOTP.mockResolvedValue(true);
    await cleanup();
    for (const id of [OWNER, ADMIN]) {
      await sql`INSERT INTO users (id, name, email, email_verified, two_factor_enabled, created_at, updated_at)
        VALUES (${id}, ${id}, ${`${id}@wait.test`}, true, true, now(), now())`;
      await sql`INSERT INTO two_factor (id, user_id, secret) VALUES (${`${id}-2fa`}, ${id}, 'x')`;
    }
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG}, 'Acme', ${ORG}, now())`;
    await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${`${ORG}-m1`}, ${ORG}, ${OWNER}, 'owner', now()), (${`${ORG}-m2`}, ${ORG}, ${ADMIN}, 'admin', now())`;
    await sql`INSERT INTO organization_subscriptions (id, organization_id) VALUES (${`${ORG}-s`}, ${ORG})`;
    as(OWNER);
  }, 30_000);

  function as(userId: string): void {
    mocks.getSession.mockResolvedValue({
      user: { id: userId, email: `${userId}@wait.test`, name: userId },
      session: {},
    });
  }

  const answerOf = async (response: Response): Promise<Answer> => ({
    status: response.status,
    ...((await response.json()) as object),
  });

  const orgContext = {
    params: Promise.resolve({ organizationId: ORG }),
  };

  async function call(
    method: "GET" | "POST" | "DELETE" | "NOTICE",
    body: object = {}
  ): Promise<Answer> {
    const handler = { GET, POST, DELETE, NOTICE }[method];
    const verb = method === "NOTICE" ? "GET" : method;
    return await answerOf(
      await handler(
        new Request("http://localhost/api", {
          method: verb,
          ...(method === "POST"
            ? {
                body: JSON.stringify({
                  name: "Acme",
                  confirmed: true,
                  ...body,
                }),
              }
            : {}),
        }),
        orgContext
      )
    );
  }

  async function start(): Promise<Answer> {
    expect(await call("POST")).toMatchObject({ code: "factors_required" });
    return await call("POST", {
      code: "111111",
      emailOtp: mocks.sendVerificationOTP.mock.lastCall?.[0].otp,
    });
  }

  async function request() {
    const [row] =
      await sql`SELECT *, delete_after AT TIME ZONE 'UTC' AS delete_after FROM organization_delete_request WHERE organization_id = ${ORG} ORDER BY created_at DESC LIMIT 1`;
    return row;
  }

  const link = async (method: "GET" | "POST", token: string) =>
    await answerOf(
      await (method === "GET" ? LINK : LINK_CANCEL)(
        new Request("http://localhost/api", { method }),
        { params: Promise.resolve({ token }) }
      )
    );

  const support = async (action: string, secret = SECRET) =>
    await answerOf(
      await SUPPORT(
        new Request("http://localhost/api", {
          method: "POST",
          headers: { Authorization: `Bearer ${secret}` },
          body: JSON.stringify({ action }),
        }),
        { params: Promise.resolve({ orgId: ORG }) }
      )
    );

  const actions = async (): Promise<string[]> =>
    (
      await sql`SELECT action FROM security_audit_log WHERE resource_id = ${ORG} ORDER BY created_at, id`
    ).map(({ action }) => action);

  const subjects = (): string[] =>
    mocks.sendNoticeEmail.mock.calls.map(([mail]) => mail.subject);

  const org = async () =>
    (
      await sql`SELECT halted_at, halted_by, deleted_at FROM organization WHERE id = ${ORG}`
    )[0];

  /** Runs the job this long after the request's 72 hours. */
  const runJob = async (afterEnd: number): Promise<string[]> => {
    const at = (await request()).delete_after.getTime() + afterEnd;
    return (await runDeleteRequests(() => new Date(at))).map((r) => r.result);
  };

  describe("the start", () => {
    it("deletes nothing, waits 72 hours and tells only the Owner", async () => {
      mocks.readContents.mockResolvedValue({
        ...EMPTY,
        leftovers: [item("accepted", "5")],
        money: [item("blocks", "1000", "0xa"), item("confirm", "7", "0xb")],
      });
      const asked = Date.now();
      expect(await call("GET")).toEqual({
        status: 200,
        atOnce: false,
        deleteAfter: expect.stringContaining("T"),
      });
      const answer = await start();
      expect(answer).toMatchObject({ status: 200, deleted: false });
      const row = await request();
      expect(row).toMatchObject({
        status: "open",
        requested_by: OWNER,
        emails: [`${OWNER}@wait.test`],
        accepted: [
          { chainId: 1, address: "0x1", raw: "5" },
          { chainId: 1, address: "0x1", raw: "7", tokenAddress: "0xb" },
        ],
      });
      const wait = row.delete_after.getTime() - asked;
      expect(wait).toBeGreaterThanOrEqual(72 * HOUR);
      expect(wait).toBeLessThan(72 * HOUR + 60_000);
      expect(answer.deleteAfter).toBe(row.delete_after.toISOString());
      expect((await org()).deleted_at).toBeNull();

      expect(mocks.sendNoticeEmail).toHaveBeenCalledTimes(1);
      const [mail] = mocks.sendNoticeEmail.mock.calls[0];
      expect(mail.email).toBe(`${OWNER}@wait.test`);
      const text = mail.paragraphs.join("\n");
      expect(text).toContain("Withdraw 1000 TOK");
      expect(text).not.toContain("Withdraw 7 TOK");
      expect(text).toMatch(/stay behind unless you withdraw them:\n- 7 TOK/);
      // The link works, and the database does not know it.
      const token = mail.link.split("/").at(-1);
      expect(token).toBe(cancelToken(row.id));
      expect(JSON.stringify(row)).not.toContain(token);
      expect(await actions()).toEqual(["org.delete_requested"]);
      expect(mocks.alertHighRiskAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: "org.delete_requested" })
      );
    });

    it("needs the confirmation and both codes", async () => {
      expect(await call("POST", { confirmed: "yes" })).toMatchObject({
        code: "not_confirmed",
      });
      await call("POST");
      expect((await call("POST", { code: "111111" })).status).toBe(401);
      expect(await request()).toBeUndefined();
    });

    it("does not start when no email was accepted for sending", async () => {
      mocks.sendNoticeEmail.mockResolvedValue(false);
      expect(await start()).toMatchObject({
        status: 503,
        code: "delete_email_failed",
      });
      expect((await request()).status).toBe("ended");
      expect(await call("NOTICE")).toMatchObject({ deletion: null });
    });

    it("tries every address twice", async () => {
      mocks.sendNoticeEmail.mockResolvedValueOnce(false);
      expect((await start()).status).toBe(200);
      expect(mocks.sendNoticeEmail).toHaveBeenCalledTimes(2);
    });

    it("refuses a second one, before any code", async () => {
      await start();
      mocks.sendVerificationOTP.mockClear();
      for (const method of ["GET", "POST"] as const) {
        expect(await call(method)).toMatchObject({
          status: 409,
          code: "organization_delete_open",
          deleteAfter: (await request()).delete_after.toISOString(),
        });
      }
      expect(mocks.sendVerificationOTP).not.toHaveBeenCalled();
    });

    it("refuses for 7 days after a transfer, and says until when", async () => {
      const transferred = (days: number) =>
        sql`INSERT INTO security_audit_log (id, organization_id, auth_method, action, resource_id, created_at)
          VALUES (${`${PREFIX}t${days}`}, ${ORG}, 'session', 'org.ownership_transferred', ${ORG}, now() - ${`${days} days`}::interval)`;
      await transferred(8);
      expect((await call("GET")).status).toBe(200);
      await transferred(6);
      for (const method of ["GET", "POST"] as const) {
        const answer = await call(method);
        expect(answer.code).toBe("organization_just_transferred");
        expect(answer.error).toContain("UTC");
      }
      expect(mocks.sendVerificationOTP).not.toHaveBeenCalled();
    });

    it("refuses a plan, an unreadable plan and an Owner nobody can tell", async () => {
      await sql`UPDATE organization_subscriptions SET provider_subscription_id = 's', status = 'active', plan = 'pro' WHERE organization_id = ${ORG}`;
      mocks.getSubscriptionDetails.mockResolvedValue({
        status: "active",
        cancelAtPeriodEnd: false,
        periodEnd: null,
      });
      expect(await call("POST")).toMatchObject({
        code: "organization_has_plan",
      });
      // Ending is enough: it does not have to be over.
      mocks.getSubscriptionDetails.mockResolvedValue({
        status: "active",
        cancelAtPeriodEnd: true,
        periodEnd: new Date(),
      });
      expect(await call("GET")).toEqual({
        status: 200,
        atOnce: false,
        deleteAfter: expect.stringContaining("T"),
      });
      mocks.getSubscriptionDetails.mockRejectedValue(new Error("down"));
      expect(await call("POST")).toMatchObject({
        code: "organization_plan_unreadable",
      });
      await sql`UPDATE users SET email_verified = false WHERE id = ${OWNER}`;
      expect(await call("POST")).toMatchObject({ code: "no_email_address" });
      expect(mocks.sendVerificationOTP).not.toHaveBeenCalled();
    });

    it("looks at the bills again after the codes", async () => {
      mocks.readContents.mockResolvedValue({
        ...EMPTY,
        invoices: [{ id: "i", amountDue: 1, currency: "usd", url: null }],
      });
      expect(await start()).toMatchObject({ code: "organization_has_unpaid" });
      expect(await request()).toBeUndefined();
    });

    it("does not start when support blocks it at the last moment", async () => {
      mocks.readContents.mockImplementation(async () => {
        await sql`UPDATE organization SET delete_blocked_at = now() WHERE id = ${ORG}`;
        return EMPTY;
      });
      expect(await start()).toMatchObject({
        code: "organization_delete_blocked",
      });
      expect(await request()).toBeUndefined();
    });

    it("tells an address that was replaced in the last 7 days too", async () => {
      const changed = (address: string, days: number) =>
        sql`INSERT INTO security_audit_log (id, actor_user_id, auth_method, action, resource_type, resource_id, diff, created_at)
          VALUES (${PREFIX + address}, ${OWNER}, 'session', 'email.changed', 'user', ${OWNER}, ${sql.json([{ kind: "E", path: ["email"], lhs: address, rhs: "x@wait.test" }])}, now() - ${`${days} days`}::interval)`;
      await changed("old@wait.test", 6);
      await changed("older@wait.test", 8);
      await start();
      const told = mocks.sendNoticeEmail.mock.calls.map(([m]) => m.email);
      expect(told).toEqual([`${OWNER}@wait.test`, "old@wait.test"]);
    });

    it("drops an open offer to transfer the organization", async () => {
      await sql`INSERT INTO ownership_transfer_request (id, organization_id, from_user_id, to_member_id, token_hash, expires_at)
        VALUES (${`${PREFIX}tr`}, ${ORG}, ${OWNER}, ${`${ORG}-m2`}, ${`${PREFIX}h`}, now() + interval '1 day')`;
      await start();
      const left =
        await sql`SELECT 1 FROM ownership_transfer_request WHERE organization_id = ${ORG}`;
      expect(left).toHaveLength(0);
    });
  });

  describe("while it waits", () => {
    beforeEach(async () => {
      await start();
      mocks.sendNoticeEmail.mockClear();
    });

    it("tells every member, and only the Owner can cancel", async () => {
      expect(await call("NOTICE")).toMatchObject({
        deletion: { requesterName: OWNER, triesUntil: null, canCancel: true },
        stopped: false,
        canReset: true,
      });
      as(ADMIN);
      expect(await call("NOTICE")).toMatchObject({
        deletion: { canCancel: false },
      });
      expect(await call("DELETE")).toMatchObject({ code: "not_owner" });
      as(`${PREFIX}stranger`);
      expect((await call("NOTICE")).status).toBe(404);
      as(OWNER);
      expect(await call("DELETE")).toEqual({
        status: 200,
        cancelled: true,
        planUntil: null,
      });
      expect(await call("DELETE")).toMatchObject({ status: 404 });
      expect((await request()).status).toBe("cancelled");
      expect(subjects()).toEqual(["The deletion of Acme was cancelled"]);
      expect(await actions()).toEqual([
        "org.delete_requested",
        "org.delete_cancelled",
      ]);
      expect(await runJob(DAY)).toEqual([]);
    });

    it("is cancelled with the link, by its button only and once", async () => {
      const token = cancelToken((await request()).id);
      expect(await link("GET", "x".repeat(43))).toMatchObject({ status: 404 });
      expect(await link("POST", "x".repeat(43))).toMatchObject({ status: 404 });
      expect(await link("GET", token)).toMatchObject({
        state: "open",
        organizationName: "Acme",
      });
      expect((await request()).status).toBe("open");
      expect(await link("POST", token)).toMatchObject({ state: "cancelled" });
      expect(await link("POST", token)).toMatchObject({ state: "cancelled" });
      expect(subjects()).toEqual(["The deletion of Acme was cancelled"]);
      // An old link does nothing to a new request.
      await start();
      for (const method of ["GET", "POST"] as const) {
        expect(await link(method, token)).toMatchObject({ state: "newer" });
      }
      expect((await request()).status).toBe("open");
      // Nor does it say that all is well once the organization is gone.
      await sql`UPDATE organization_delete_request SET status = 'deleted' WHERE status = 'open'`;
      await sql`UPDATE organization SET deleted_at = now(), deactivated_at = now() WHERE id = ${ORG}`;
      expect(await link("GET", token)).toMatchObject({ state: "deleted" });
      const newest = cancelToken((await request()).id);
      await sql`UPDATE organization SET deleted_at = NULL WHERE id = ${ORG}`;
      expect(await link("GET", newest)).toMatchObject({ state: "restored" });
    });

    it("can be cancelled when every other call is used up", async () => {
      for (let count = 0; count < 31; count += 1) {
        await call("GET");
      }
      expect((await call("GET")).status).toBe(429);
      expect(await call("DELETE")).toMatchObject({ status: 200 });
    });

    it("says until when a plan is valid that stays cancelled", async () => {
      await sql`UPDATE organization_subscriptions SET cancel_at_period_end = true, current_period_end = '2100-01-02T03:04:00Z' WHERE organization_id = ${ORG}`;
      expect(await call("DELETE")).toMatchObject({
        planUntil: "2100-01-02T03:04:00.000Z",
      });
      const [mail] = mocks.sendNoticeEmail.mock.calls[0];
      expect(mail.paragraphs.join()).toContain("valid until 2 Jan 2100");
    });

    it.each([
      ["a plan that goes on", false, "2100-01-02"],
      ["one that is over", true, "2020-01-02"],
    ])("says nothing about %s", async (_, ends, until) => {
      await sql`UPDATE organization_subscriptions SET cancel_at_period_end = ${ends}, current_period_end = ${until} WHERE organization_id = ${ORG}`;
      expect(await call("DELETE")).toMatchObject({ planUntil: null });
    });

    it("limits how often links are tried", async () => {
      for (let count = 0; count < 30; count += 1) {
        await link("GET", "x".repeat(43));
      }
      expect((await link("GET", "x".repeat(43))).status).toBe(429);
    });

    it("lets support cancel it and block new ones", async () => {
      expect((await support("cancel", "wrong")).status).toBe(401);
      expect((await support("other")).status).toBe(400);
      expect(await support("block")).toMatchObject({ cancelled: true });
      expect((await support("cancel")).status).toBe(404);
      expect(await call("POST")).toMatchObject({
        code: "organization_delete_blocked",
      });
      expect(await support("allow")).toMatchObject({ cancelled: false });
      expect((await start()).status).toBe(200);
      expect(await actions()).toEqual([
        "org.delete_requested",
        "org.delete_blocked",
        "org.delete_cancelled",
        "org.delete_allowed",
        "org.delete_requested",
      ]);
    });

    it("keeps the Owner and their addresses, whoever asks the database", async () => {
      const refused = { constraint_name: "org_delete_request_open" };
      const tries = [
        () => sql`UPDATE member SET role = 'admin' WHERE id = ${`${ORG}-m1`}`,
        () => sql`DELETE FROM member WHERE id = ${`${ORG}-m1`}`,
        () => sql`UPDATE users SET email = 'x@wait.test' WHERE id = ${OWNER}`,
        () => sql`UPDATE users SET step_up_email = 'x' WHERE id = ${OWNER}`,
      ];
      for (const attempt of tries) {
        await expect(attempt()).rejects.toMatchObject(refused);
      }
      expect(await hasOpenDeleteRequest(OWNER)).toBe(true);
      // Others are free, and so is everything else about the Owner.
      await sql`UPDATE users SET name = 'New' WHERE id = ${OWNER}`;
      await sql`UPDATE users SET email = 'y@wait.test' WHERE id = ${ADMIN}`;
      await sql`UPDATE member SET role = 'viewer' WHERE id = ${`${ORG}-m2`}`;
      await call("DELETE");
      await sql`UPDATE users SET email = 'x@wait.test' WHERE id = ${OWNER}`;
      expect(await hasOpenDeleteRequest(OWNER)).toBe(false);
    });
  });

  describe("the job", () => {
    /** Started, and the reminder of the day before is out. */
    const begin = async (): Promise<void> => {
      await start();
      await sql`UPDATE organization_delete_request SET reminded_at = now() WHERE status = 'open'`;
    };
    const notReminded = () =>
      sql`UPDATE organization_delete_request SET reminded_at = NULL WHERE organization_id = ${ORG}`;
    const addRuns = async (...states: string[]): Promise<void> => {
      await sql`INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges) VALUES (${`${PREFIX}flow`}, 'w', ${OWNER}, ${ORG}, '[]', '[]')`;
      for (const status of states) {
        await sql`INSERT INTO workflow_executions (id, workflow_id, organization_id, user_id, status) VALUES (${PREFIX + status}, ${`${PREFIX}flow`}, ${ORG}, ${OWNER}, ${status})`;
      }
    };
    const statusOf = async (run: string): Promise<string> =>
      (
        await sql`SELECT status FROM workflow_executions WHERE id = ${PREFIX + run}`
      )[0].status;

    beforeEach(async () => {
      await begin();
      mocks.sendNoticeEmail.mockClear();
    });

    it("reminds once, a day before, then deletes at the end", async () => {
      await notReminded();
      expect(await runJob(-25 * HOUR)).toEqual([]);
      expect(await runJob(-23 * HOUR)).toEqual(["reminded"]);
      expect(await runJob(-22 * HOUR)).toEqual([]);
      expect(subjects()).toHaveLength(1);
      expect(subjects()[0]).toMatch(/^Acme will be deleted on /);
      expect((await org()).deleted_at).toBeNull();

      expect(await runJob(1)).toEqual(["deleted"]);
      expect((await org()).deleted_at).not.toBeNull();
      expect((await request()).status).toBe("deleted");
      expect(await runJob(DAY)).toEqual([]);
      const token = cancelToken((await request()).id);
      expect(await link("POST", token)).toMatchObject({ state: "deleted" });
    });

    it("names a network that was switched off meanwhile", async () => {
      await notReminded();
      mocks.readContents.mockResolvedValue({
        ...EMPTY,
        switchedOffNetworks: ["Fantom"],
      });
      expect(await runJob(-23 * HOUR)).toEqual(["reminded"]);
      const { paragraphs } = mocks.sendNoticeEmail.mock.calls[0][0] as {
        paragraphs: string[];
      };
      expect(paragraphs.join("\n")).toMatch(
        /Switched off in KeeperHub.*\n- Fantom/
      );
      expect(await runJob(1)).toEqual(["deleted"]);
    });

    it("tries again every hour, tells once, and gives up after 7 days", async () => {
      mocks.readContents.mockResolvedValue(MONEY);
      expect(await runJob(0)).toEqual(["waiting"]);
      expect(await runJob(HOUR / 2)).toEqual([]);
      expect(await runJob(HOUR)).toEqual(["waiting"]);
      expect(subjects()).toEqual(["Acme could not be deleted yet"]);
      expect((await org()).halted_at).toBeNull();
      const { deletion } = (await call("NOTICE")) as unknown as {
        deletion: { triesUntil: string };
      };
      expect(Date.parse(deletion.triesUntil)).toBe(
        (await request()).delete_after.getTime() + 7 * DAY
      );
      expect(await runJob(7 * DAY - 1)).toEqual(["waiting"]);
      expect(await runJob(7 * DAY)).toEqual(["given up"]);
      expect((await request()).status).toBe("given_up");
      expect(subjects()).toEqual([
        "Acme could not be deleted yet",
        "Acme was not deleted",
      ]);
      expect((await org()).deleted_at).toBeNull();
    });

    it("goes on by itself once it is solved", async () => {
      mocks.readContents.mockResolvedValue(MONEY);
      await runJob(0);
      mocks.readContents.mockResolvedValue(EMPTY);
      expect(await runJob(HOUR)).toEqual(["deleted"]);
    });

    it("keeps to what was accepted, up to that amount", async () => {
      await call("DELETE");
      mocks.readContents.mockResolvedValue({
        ...EMPTY,
        leftovers: [item("accepted", "5")],
      });
      await begin();
      // The fee fell, so the same rest would now be worth moving.
      mocks.readContents.mockResolvedValue({
        ...EMPTY,
        money: [item("blocks", "6")],
      });
      expect(await runJob(0)).toEqual(["waiting"]);
      mocks.readContents.mockResolvedValue({
        ...EMPTY,
        money: [item("blocks", "5")],
      });
      expect(await runJob(HOUR)).toEqual(["deleted"]);
    });

    it("waits a day after a try that had stopped runs", async () => {
      mocks.readContents.mockResolvedValueOnce(EMPTY).mockResolvedValue(MONEY);
      expect(await runJob(0)).toEqual(["waiting"]);
      expect((await org()).halted_at).toBeNull();
      expect(await runJob(2 * HOUR)).toEqual([]);
      expect(await runJob(DAY)).toEqual(["waiting"]);
    });

    it("leaves no stop behind when a try crashes", async () => {
      mocks.readContents
        .mockResolvedValueOnce(EMPTY)
        .mockRejectedValue(new Error("crash"));
      expect(await runJob(0)).toEqual(["waiting"]);
      expect((await org()).halted_at).toBeNull();
      // The whole job gone, right after it had stopped the organization.
      await call("DELETE");
      await sql`UPDATE organization SET halted_at = date_trunc('milliseconds', now()), halted_by = ${HALTED_BY_DELETE} WHERE id = ${ORG}`;
      await runJob(0);
      expect((await org()).halted_at).toBeNull();
      // Somebody else's stop stays.
      await sql`UPDATE organization SET halted_at = now(), halted_by = 'flow' WHERE id = ${ORG}`;
      await runJob(0);
      expect((await org()).halted_at).not.toBeNull();
      expect(await call("NOTICE")).toMatchObject({ stopped: true });
    });

    it("deletes once and tells once when two run at the same time", async () => {
      const at = new Date((await request()).delete_after.getTime());
      const both = await Promise.all([
        runDeleteRequests(() => at),
        runDeleteRequests(() => at),
      ]);
      expect(both.flat().map((r) => r.result)).toEqual(["deleted"]);
      expect(mocks.sendOrganizationDeletedEmail).toHaveBeenCalledTimes(2);
      const told = mocks.sendOrganizationDeletedEmail.mock.calls.map(
        ([m]) => m.email
      );
      expect(new Set(told).size).toBe(2);
    });

    it("either cancels or deletes, never both", async () => {
      const { id } = await request();
      // Cancelled after the last look, right before the last transaction.
      mocks.readContents
        .mockResolvedValueOnce(EMPTY)
        .mockImplementationOnce(async () => {
          await endDeleteRequest(id, {
            status: "cancelled",
            actor: { userId: OWNER, authMethod: "session", actorLabel: null },
          });
          return EMPTY;
        });
      expect(await runJob(0)).toEqual(["ended meanwhile"]);
      expect(await org()).toMatchObject({ deleted_at: null, halted_at: null });
      expect((await request()).status).toBe("cancelled");
      expect(subjects()).toEqual([]);

      await begin();
      const token = cancelToken((await request()).id);
      const [, answer] = await Promise.all([runJob(0), link("POST", token)]);
      const gone = (await org()).deleted_at !== null;
      expect(answer.state).toBe(gone ? "deleted" : "cancelled");
      expect((await request()).status).toBe(gone ? "deleted" : "cancelled");
    });

    it("does not delete when the cancel is written but its stop is still on", async () => {
      await addRuns("pending");
      mocks.readContents
        .mockResolvedValueOnce(EMPTY)
        .mockImplementationOnce(async () => {
          await sql`UPDATE organization_delete_request SET status = 'cancelled' WHERE organization_id = ${ORG}`;
          return EMPTY;
        });
      await runJob(0);
      expect((await org()).deleted_at).toBeNull();
      expect((await request()).status).toBe("cancelled");
      expect(await statusOf("pending")).toBe("pending");
    });

    it("starts the organization again at once when it is cancelled during a try", async () => {
      await addRuns("running");
      expect(await runJob(0)).toEqual(["stopping"]);
      expect(await org()).toMatchObject({ halted_by: HALTED_BY_DELETE });
      // The banner tells about the delete, not about the stop it set.
      expect(await call("NOTICE")).toMatchObject({
        stopped: false,
        deletion: { isRunning: true },
      });
      await call("DELETE");
      expect((await org()).halted_at).toBeNull();
    });

    it("moves the end when the job was down over the reminder", async () => {
      await notReminded();
      const end = (await request()).delete_after.getTime();
      expect(await runJob(HOUR)).toEqual(["reminded"]);
      expect((await request()).delete_after.getTime()).toBe(end + 25 * HOUR);
      expect(await runJob(-1)).toEqual([]);
      expect(await runJob(0)).toEqual(["deleted"]);
    });

    it("moves the end when the reminder comes shortly before it", async () => {
      await notReminded();
      const end = (await request()).delete_after.getTime();
      expect(await runJob(-HOUR)).toEqual(["reminded"]);
      expect((await request()).delete_after.getTime()).toBe(end + 23 * HOUR);
    });

    it("waits a week at most for a reminder that nobody gets", async () => {
      await notReminded();
      mocks.sendNoticeEmail.mockResolvedValue(false);
      const end = (await request()).delete_after.getTime();
      const at = async (hours: number) =>
        (await runDeleteRequests(() => new Date(end + hours * HOUR))).map(
          (r) => r.result
        );
      expect(await at(1)).toEqual(["reminded"]);
      expect(await at(26)).toEqual(["reminded"]);
      expect(await at(7 * 24 + 1)).toEqual(["reminded"]);
      expect(await at(7 * 24 + 24)).toEqual([]);
      expect(await at(7 * 24 + 25)).toEqual(["deleted"]);
    });

    it("sends the reminder again when nobody got it, and without a list", async () => {
      await notReminded();
      mocks.readContents.mockRejectedValue(new Error("down"));
      mocks.sendNoticeEmail.mockResolvedValue(false);
      expect(await runJob(-23 * HOUR)).toEqual(["reminded"]);
      expect(await runJob(-22.5 * HOUR)).toEqual([]);
      mocks.sendNoticeEmail.mockResolvedValue(true);
      expect(await runJob(-22 * HOUR)).toEqual(["reminded"]);
      expect(await runJob(-21 * HOUR)).toEqual([]);
    });

    it("renews the link when the secret of the server has changed", async () => {
      await notReminded();
      vi.stubEnv("BETTER_AUTH_SECRET", "another-server-secret-32-bytes-long");
      await runJob(-23 * HOUR);
      const token = mocks.sendNoticeEmail.mock.lastCall?.[0].link
        .split("/")
        .at(-1);
      expect(await link("GET", token)).toMatchObject({ state: "open" });
    });

    it("tells once when a try only fails, and later what is in the way", async () => {
      mocks.readContents.mockRejectedValue(new Error("down"));
      expect(await runJob(0)).toEqual(["waiting"]);
      // Nothing was stopped, so an hour is enough.
      expect(await runJob(HOUR)).toEqual(["waiting"]);
      expect(subjects()).toHaveLength(1);
      expect(mocks.sendNoticeEmail.mock.calls[0][0].paragraphs[0]).toContain(
        "could not finish it"
      );
      mocks.readContents.mockResolvedValue(MONEY);
      await runJob(2 * HOUR);
      await runJob(3 * HOUR);
      expect(subjects()).toHaveLength(2);
      expect(
        (await actions()).filter((name) => name === "org.delete_held_back")
      ).toHaveLength(2);
    });

    it("stores the stop with the request, so a crash cannot lose it", async () => {
      const stored: unknown[] = [];
      mocks.readContents
        .mockResolvedValueOnce(EMPTY)
        .mockImplementationOnce(async () => {
          const { halted_at, halt_started_at } = await request();
          stored.push(halted_at, (await org()).halted_at, halt_started_at);
          return MONEY;
        });
      await runJob(0);
      expect(stored[0]).not.toBeNull();
      expect(stored[0]).toEqual(stored[1]);
      expect(stored[2]).not.toBeNull();
      // As that crash left it: the next try takes the stop off.
      await sql`UPDATE organization SET halted_at = date_trunc('milliseconds', now()), halted_by = ${HALTED_BY_DELETE} WHERE id = ${ORG}`;
      await sql`UPDATE organization_delete_request SET halted_at = (SELECT halted_at FROM organization WHERE id = ${ORG}), halt_started_at = now(), next_try_at = NULL WHERE organization_id = ${ORG}`;
      mocks.readContents.mockResolvedValue(MONEY);
      expect(await runJob(0)).toEqual(["waiting"]);
      expect((await org()).halted_at).toBeNull();
    });

    it("cancels no run once it is cancelled during the last look", async () => {
      await addRuns("running");
      expect(await runJob(0)).toEqual(["stopping"]);
      await sql`UPDATE organization_delete_request SET halt_started_at = now() - interval '11 minutes' WHERE organization_id = ${ORG}`;
      mocks.readContents.mockImplementationOnce(async () => {
        await call("DELETE");
        return EMPTY;
      });
      expect(await runJob(0)).toEqual(["ended meanwhile"]);
      expect(await statusOf("running")).toBe("running");
    });

    it("waits a day after a try that crashed once it had stopped runs", async () => {
      mocks.readContents
        .mockResolvedValueOnce(EMPTY)
        .mockRejectedValueOnce(new Error("down"));
      expect(await runJob(0)).toEqual(["waiting"]);
      expect(await runJob(2 * HOUR)).toEqual([]);
      expect(await runJob(DAY)).toEqual(["deleted"]);
    });

    it("counts the 7 days from the first try, also when it only stopped runs", async () => {
      await addRuns("running");
      await runJob(0);
      const [{ same }] =
        await sql`SELECT first_tried_at = delete_after AS same FROM organization_delete_request WHERE organization_id = ${ORG}`;
      expect(same).toBe(true);
      // Another request that is open keeps the stop on.
      await runJob(-DAY);
      expect((await org()).halted_at).not.toBeNull();
    });

    it("stops nothing when it is cancelled while a try reads", async () => {
      await addRuns("running", "pending");
      mocks.readContents.mockImplementationOnce(async () => {
        await call("DELETE");
        return EMPTY;
      });
      expect(await runJob(0)).toEqual(["ended meanwhile"]);
      expect((await org()).halted_at).toBeNull();
      expect(await statusOf("pending")).toBe("pending");
    });

    it("answers a cancel that comes too late, also inside the last step", async () => {
      let letGo: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      const holding = sql.begin(async (tx) => {
        await tx`SELECT 1 FROM organization_subscriptions WHERE organization_id = ${ORG} FOR UPDATE`;
        await held;
      });
      const job = runJob(0);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const cancel = call("DELETE");
      await new Promise((resolve) => setTimeout(resolve, 300));
      letGo();
      await holding;
      expect(await job).toEqual(["deleted"]);
      expect(await cancel).toMatchObject({ status: 404 });
    });

    it("lets nobody take its stop off but the one who cancels", async () => {
      await addRuns("running");
      await runJob(0);
      const reset = () =>
        resetOrgCircuitBreaker({
          organizationId: ORG,
          requestedByUserId: ADMIN,
        });
      expect(await reset()).toEqual({ reset: false, reason: "being_deleted" });
      expect((await org()).halted_at).not.toBeNull();
      await sql`UPDATE organization SET halted_by = 'flow' WHERE id = ${ORG}`;
      expect(await reset()).toEqual({ reset: true, wasHalted: true });
    });

    it("takes a request over from a job that crashed, after 15 minutes", async () => {
      await sql`UPDATE organization_delete_request SET claimed_until = delete_after + interval '15 minutes' WHERE organization_id = ${ORG}`;
      expect(await runJob(14 * 60_000)).toEqual([]);
      expect(await runJob(15 * 60_000)).toEqual(["deleted"]);
    });

    it("ends when the organization was closed or has another Owner", async () => {
      await sql`UPDATE organization SET deactivated_at = now() WHERE id = ${ORG}`;
      expect(await runJob(0)).toEqual(["ended"]);
      await sql`UPDATE organization SET deactivated_at = NULL WHERE id = ${ORG}`;
      await begin();
      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = 'replica'`;
        await tx`UPDATE member SET role = 'admin' WHERE id = ${`${ORG}-m1`}`;
      });
      expect(await runJob(0)).toEqual(["ended"]);
      const why = mocks.sendNoticeEmail.mock.calls
        .filter(([mail]) => mail.subject === "Acme will not be deleted")
        .map(([mail]) => mail.paragraphs[0]);
      expect(why).toHaveLength(2);
      expect(why[0]).toContain("KeeperHub closed the organization");
      expect(why[1]).toContain("not the Owner any more");
    });

    it("cannot be cancelled once it is deleted", async () => {
      await runJob(0);
      const cancel = endDeleteRequest((await request()).id, {
        status: "cancelled",
        actor: { userId: OWNER, authMethod: "session", actorLabel: null },
      });
      expect(await cancel).toBeNull();
      expect((await request()).status).toBe("deleted");
    });

    it("ends when the Owner is gone, and a start nobody finished", async () => {
      await sql`UPDATE users SET deactivated_at = now() WHERE id = ${OWNER}`;
      expect(await runJob(0)).toEqual(["ended"]);
      expect(subjects()).toEqual(["Acme will not be deleted"]);
      // Closing the account had closed the organization with it.
      await sql`UPDATE users SET deactivated_at = NULL WHERE id = ${OWNER}`;
      await sql`UPDATE organization SET deactivated_at = NULL WHERE id = ${ORG}`;
      await begin();
      await sql`UPDATE organization_delete_request SET told_at = NULL WHERE status = 'open'`;
      expect(await runDeleteRequests()).toEqual([]);
      const later = new Date(Date.now() + 11 * 60_000);
      expect((await runDeleteRequests(() => later))[0].result).toBe("ended");
      expect((await org()).deleted_at).toBeNull();
    });
  });

  it("does not let a new address slip in while the request is written", async () => {
    let commit: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const changing = sql.begin(async (tx) => {
      await tx`UPDATE users SET email = 'first@wait.test' WHERE id = ${OWNER}`;
      await held;
    });
    await call("POST");
    const asking = call("POST", {
      code: "111111",
      emailOtp: mocks.sendVerificationOTP.mock.lastCall?.[0].otp,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    commit();
    await changing;
    expect((await asking).status).toBe(200);
    expect((await request()).emails).toEqual(["first@wait.test"]);
  });
});
