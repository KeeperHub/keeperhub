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
const {
  getSubscriptionDetails,
  getSession,
  sendVerificationOTP,
  alertHighRiskAudit,
} = vi.hoisted(() => ({
  getSubscriptionDetails: vi.fn(),
  getSession: vi.fn(),
  sendVerificationOTP: vi.fn(),
  alertHighRiskAudit: vi.fn(),
}));
vi.mock("@/lib/billing/providers", () => ({
  getBillingProvider: () => ({
    getSubscriptionDetails,
    listOpenInvoices: async () => [],
  }),
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/security/audit-alerts", () => ({ alertHighRiskAudit }));
const { readContents } = vi.hoisted(() => ({ readContents: vi.fn() }));
vi.mock("@/lib/org/delete-contents", () => ({ readContents }));
vi.mock("@/lib/email", () => ({ sendVerificationOTP }));
vi.mock("@/lib/security/totp-verify", () => ({
  verifyUserTotp: async (_secret: string, code: string) => code === "111111",
}));

import { GET as CONTENTS } from "@/app/api/organizations/[organizationId]/deletion/contents/route";
import {
  GET,
  POST,
} from "@/app/api/organizations/[organizationId]/deletion/route";
import { db } from "@/lib/db";
import { resetDualFactorRateLimitState } from "@/lib/mfa/dual-factor-rate-limit";
import { contentsLimiter, deleteLimiter } from "@/lib/org/delete-limit";
import { purgeExpiredAuditEvents } from "@/lib/security/audit-retention";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test-org-delete-";
const ORG = `${PREFIX}org`;
const OTHER = `${PREFIX}other`;
const OWNER = `${PREFIX}owner`;
const ADMIN = `${PREFIX}admin`;
const STRANGER = `${PREFIX}stranger`;
const SUBSCRIPTION = `${PREFIX}sub`;

type Answer = { status: number; code?: string; error?: string };

describe("deleting an organization", () => {
  let sql: ReturnType<typeof postgres>;

  async function cleanup(): Promise<void> {
    const mine = `${PREFIX}%`;
    // The audit log is append-only; this role skips its guard, here only.
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`DELETE FROM security_audit_log WHERE organization_id LIKE ${mine} OR resource_id LIKE ${mine} OR actor_user_id LIKE ${mine}`;
    });
    await sql`DELETE FROM workflow_executions WHERE id LIKE ${mine}`;
    for (const table of [
      "direct_executions",
      "idempotency_records",
      "organization_spend_caps",
      "org_value_reservations",
      "execution_debt",
      "mcp_oauth_refresh_tokens",
      "mcp_oauth_auth_codes",
    ]) {
      await sql`DELETE FROM ${sql(table)} WHERE organization_id LIKE ${mine}`;
    }
    await sql`DELETE FROM workflows WHERE organization_id LIKE ${mine}`;
    await sql`DELETE FROM organization WHERE id LIKE ${mine}`;
    await sql`DELETE FROM sessions WHERE user_id LIKE ${mine}`;
    await sql`DELETE FROM verifications WHERE identifier LIKE ${`%${mine}`}`;
    await sql`DELETE FROM users WHERE id LIKE ${mine}`;
  }

  beforeAll(() => {
    assertTestDatabase(DATABASE_URL);
    vi.stubEnv("BETTER_AUTH_SECRET", "db-test-server-secret-32-bytes-long");
    sql = postgres(DATABASE_URL, { max: 2, onnotice: () => undefined });
  });

  afterAll(async () => {
    await cleanup();
    await sql.end();
    vi.unstubAllEnvs();
  }, 60_000);

  // A fresh organization with everything a new one can have, each time.
  beforeEach(async () => {
    await cleanup();
    vi.clearAllMocks();
    resetDualFactorRateLimitState();
    deleteLimiter.__reset();
    contentsLimiter.__reset();
    readContents.mockResolvedValue({ money: [] });
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "true");
    sendVerificationOTP.mockResolvedValue(true);
    as(OWNER);
    for (const id of [OWNER, ADMIN, STRANGER]) {
      await sql`INSERT INTO users (id, name, email, email_verified, two_factor_enabled, created_at, updated_at)
        VALUES (${id}, ${id}, ${`${id}@delete.test`}, true, true, now(), now())`;
      await sql`INSERT INTO two_factor (id, user_id, secret) VALUES (${`${id}-2fa`}, ${id}, 'x')`;
    }
    for (const id of [ORG, OTHER]) {
      await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${id}, 'Acme', ${id}, now())`;
      await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${`${id}-m1`}, ${id}, ${OWNER}, 'owner', now())`;
      await sql`INSERT INTO organization_subscriptions (id, organization_id) VALUES (${`${id}-s`}, ${id})`;
      await sql`INSERT INTO mcp_oauth_refresh_tokens (id, token_hash, client_id, user_id, organization_id, scope, expires_at)
        VALUES (${`${id}-t`}, ${`${id}-t`}, 'c', ${OWNER}, ${id}, 's', now() + interval '1 day')`;
      await sql`INSERT INTO sessions (id, user_id, token, active_organization_id, expires_at, created_at, updated_at)
        VALUES (${`${id}-se`}, ${OWNER}, ${`${id}-se`}, ${id}, now() + interval '1 day', now(), now())`;
    }
    await sql`INSERT INTO invitation (id, organization_id, email, role, status, expires_at, inviter_id)
      VALUES (${`${ORG}-i`}, ${ORG}, 'guest@delete.test', 'member', 'pending', now() + interval '1 day', ${OWNER})`;
    await sql`INSERT INTO mcp_oauth_auth_codes (id, code, client_id, redirect_uri, scope, user_id, organization_id, code_challenge, code_challenge_method, expires_at)
      VALUES (${`${ORG}-c`}, ${`${ORG}-c`}, 'c', 'u', 's', ${OWNER}, ${ORG}, 'x', 'S256', now() + interval '1 day')`;
  }, 60_000);

  const addAdmin = () =>
    sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${`${ORG}-m2`}, ${ORG}, ${ADMIN}, 'admin', now())`;

  function as(userId: string | null, session: object = {}): void {
    getSession.mockResolvedValue(
      userId && {
        user: { id: userId, email: `${userId}@delete.test`, name: userId },
        session,
      }
    );
  }

  async function call(
    method: "GET" | "POST" | "CONTENTS",
    body: object = {},
    organizationId = ORG
  ): Promise<Answer> {
    const handler = { GET, POST, CONTENTS }[method];
    const response = await handler(
      new Request("http://localhost/api", {
        method: method === "POST" ? "POST" : "GET",
        ...(method === "POST"
          ? { body: JSON.stringify({ name: "Acme", ...body }) }
          : {}),
      }),
      { params: Promise.resolve({ organizationId }) }
    );
    return { status: response.status, ...((await response.json()) as object) };
  }

  /** Asks for the codes and returns the right ones. */
  async function codes(): Promise<{ code: string; emailOtp: string }> {
    expect(await call("POST")).toMatchObject({ code: "factors_required" });
    return {
      code: "111111",
      emailOtp: sendVerificationOTP.mock.lastCall?.[0].otp,
    };
  }

  async function content(id = ORG): Promise<Record<string, number>> {
    const [row] = await sql`SELECT
      (SELECT count(*)::int FROM organization WHERE id = ${id}) AS organization,
      (SELECT count(*)::int FROM member WHERE organization_id = ${id}) AS members,
      (SELECT count(*)::int FROM invitation WHERE organization_id = ${id}) AS invitations,
      (SELECT count(*)::int FROM organization_subscriptions WHERE organization_id = ${id}) AS plan,
      (SELECT count(*)::int FROM mcp_oauth_refresh_tokens WHERE organization_id = ${id}) AS tokens,
      (SELECT count(*)::int FROM mcp_oauth_auth_codes WHERE organization_id = ${id}) AS codes,
      (SELECT count(*)::int FROM sessions WHERE active_organization_id = ${id}) AS sessions`;
    return row;
  }

  async function refusedWithoutCode(expected: Answer): Promise<void> {
    const before = await content();
    expect(await call("GET")).toMatchObject(expected);
    expect(await call("POST", { confirmed: true })).toMatchObject(expected);
    expect(sendVerificationOTP).not.toHaveBeenCalled();
    expect(await content()).toEqual(before);
  }

  /** Not deleted at once: it waits, and that has to be confirmed first. */
  async function waitsFirst(): Promise<void> {
    const before = await content();
    expect(await call("GET")).toMatchObject({ status: 200, atOnce: false });
    expect(await call("POST")).toMatchObject({ code: "not_confirmed" });
    expect(sendVerificationOTP).not.toHaveBeenCalled();
    expect(await content()).toEqual(before);
  }

  it("shows what is still in it to the Owner only", async () => {
    const refusals: [string | null, object, object][] = [
      [null, {}, { status: 401 }],
      [ADMIN, {}, { status: 403, code: "not_owner" }],
      [STRANGER, {}, { status: 403, code: "not_owner" }],
      [OWNER, { requiresMfa: true }, { status: 403 }],
    ];
    for (const [user, session, expected] of refusals) {
      as(user, session);
      expect(await call("CONTENTS")).toMatchObject(expected);
    }
    expect(readContents).not.toHaveBeenCalled();
    as(OWNER);
    expect(await call("CONTENTS")).toEqual({ status: 200, money: [] });
    expect(readContents).toHaveBeenCalledExactlyOnceWith(ORG);
    readContents.mockRejectedValue(new Error("secret"));
    expect(await call("CONTENTS")).toEqual({
      status: 500,
      error: "We could not check what is still in it. Try again later.",
    });
  });

  it("limits how often it is listed, apart from the delete itself", async () => {
    for (let count = 0; count < 10; count += 1) {
      expect((await call("CONTENTS")).status).toBe(200);
    }
    expect(await call("CONTENTS")).toMatchObject({ code: "rate_limited" });
    expect((await call("GET")).status).toBe(200);
  });

  it("deletes all of it, nothing else, and keeps one entry about it", async () => {
    const other = await content(OTHER);
    expect(await call("GET")).toEqual({ status: 200, atOnce: true });
    expect(sendVerificationOTP).not.toHaveBeenCalled();
    expect(await call("POST", await codes())).toMatchObject({ status: 200 });

    expect(Object.values(await content())).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(alertHighRiskAudit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "org.deleted", resourceId: ORG })
    );
    expect(await content(OTHER)).toEqual(other);
    const entries =
      await sql`SELECT * FROM security_audit_log WHERE resource_id = ${ORG}`;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "org.deleted",
      organization_id: null,
      actor_user_id: OWNER,
      // Never purged, so nothing about a person or the organization's name.
      organization_label: null,
      actor_label: null,
      metadata: null,
      diff: null,
    });

    // Three years later the cleanup removes other entries, not this one.
    await sql`INSERT INTO security_audit_log (id, actor_user_id, auth_method, action, resource_id)
      VALUES (${`${PREFIX}old`}, ${OWNER}, 'session', 'org.updated', ${`${PREFIX}old`})`;
    // One whose organization row stays names people, so it is not kept.
    await sql`INSERT INTO security_audit_log (id, organization_id, auth_method, action, resource_id)
      VALUES (${`${PREFIX}in-use`}, ${OTHER}, 'session', 'org.deleted', ${`${PREFIX}in-use`})`;
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`UPDATE security_audit_log SET created_at = now() - interval '3 years' WHERE resource_id LIKE ${`${PREFIX}%`}`;
    });
    await purgeExpiredAuditEvents(new Date());
    const kept =
      await sql`SELECT resource_id FROM security_audit_log WHERE resource_id LIKE ${`${PREFIX}%`}`;
    expect(kept.map((row) => row.resource_id)).toEqual([ORG]);
  });

  const key = (name: string): string => `${PREFIX}${name}`;
  const addWorkflow = () =>
    sql`INSERT INTO workflows (id, name, user_id, nodes, edges, organization_id) VALUES (${key("wf")}, 'w', ${OWNER}, '[]', '[]', ${ORG})`;
  const addOverage = () =>
    sql`INSERT INTO overage_billing_records (id, organization_id, period_start, period_end, execution_limit, total_executions, overage_count, overage_rate_cents, total_charge_cents)
      VALUES (${key("ov")}, ${ORG}, now(), now(), 1, 2, 1, 1, 1)`;

  // One organization's row for every table that refuses, by table name.
  const REFUSING: Record<string, () => Promise<unknown>> = {
    security_audit_log: () =>
      sql`INSERT INTO security_audit_log (id, organization_id, auth_method, action) VALUES (${key("a")}, ${ORG}, 'session', 'org.updated')`,
    workflow_executions: () =>
      sql`INSERT INTO workflow_executions (id, workflow_id, user_id, status, organization_id)
        SELECT ${key("run")}, w.id, w.user_id, 'success', w.organization_id FROM workflows w WHERE w.id = ${key("wf")}`,
    direct_executions: () =>
      sql`INSERT INTO direct_executions (id, organization_id, api_key_id, type) VALUES (${key("d")}, ${ORG}, 'k', 't')`,
    idempotency_records: () =>
      sql`INSERT INTO idempotency_records (id, organization_id, scope, idempotency_key, request_hash, expires_at) VALUES (${key("i")}, ${ORG}, 's', 'k', 'h', now())`,
    organization_spend_caps: () => addSpendCap(),
    org_value_reservations: () =>
      sql`INSERT INTO org_value_reservations (id, organization_id, value_wei) VALUES (${key("v")}, ${ORG}, '1')`,
    payg_payments: () =>
      sql`INSERT INTO payg_payments (id, organization_id, execution_id, amount_raw, chain_id, payer_address, treasury_address) VALUES (${key("p")}, ${ORG}, 'e', '1', 1, 'a', 'b')`,
    overage_billing_records: addOverage,
    tempo_held_payments: () =>
      sql`INSERT INTO tempo_held_payments (id, organization_id, chain_id, from_address, to_address, token_address, amount_raw, serialized_tx, precomputed_hash, nonce_key, valid_before)
        VALUES (${key("h")}, ${ORG}, 4217, 'a', 'b', 'c', '1', '0x', ${key("h")}, '1', 1)`,
    gas_sponsorship_delegations: () =>
      sql`INSERT INTO gas_sponsorship_delegations (id, organization_id, wallet_address, chain_id, delegation_tx_hash, implementation_address)
        VALUES (${key("g")}, ${ORG}, 'a', 1, '0x', 'b')`,
  };

  const addSpendCap = () =>
    sql`INSERT INTO organization_spend_caps (id, organization_id) VALUES (${key("cap")}, ${ORG})`;

  it("is not deleted at once: somebody else is in it", async () => {
    await addAdmin();
    await waitsFirst();
  });

  it("asks for the right name before any code", async () => {
    for (const name of ["acme", "", undefined]) {
      expect(await call("POST", { name })).toMatchObject({
        status: 400,
        code: "wrong_name",
      });
    }
    expect(sendVerificationOTP).not.toHaveBeenCalled();
  });

  it.each(Object.keys(REFUSING))(
    "is not deleted at once: a row in %s",
    async (table) => {
      await addWorkflow();
      await REFUSING[table]();
      await waitsFirst();
    }
  );

  it("refuses before any code: a debt", async () => {
    // Its billing record belongs to another organization, so only it counts.
    await addOverage();
    await sql`UPDATE overage_billing_records SET organization_id = ${OTHER} WHERE id = ${key("ov")}`;
    await sql`INSERT INTO execution_debt (id, organization_id, overage_record_id, debt_executions, enforced_at) VALUES (${key("debt")}, ${ORG}, ${key("ov")}, 1, now())`;
    await refusedWithoutCode({ status: 409, code: "organization_has_unpaid" });
  });

  it("is not deleted at once: an older run without the organization's ID", async () => {
    await addWorkflow();
    await REFUSING.workflow_executions();
    await sql`UPDATE workflow_executions SET organization_id = NULL WHERE id = ${key("run")}`;
    await waitsFirst();
  });

  it("is not deleted at once: a payment customer without a subscription", async () => {
    await sql`UPDATE organization_subscriptions SET provider_customer_id = ${key("cus")} WHERE organization_id = ${ORG}`;
    await waitsFirst();
  });

  // A new table with an organization in it fails here until somebody decides:
  // refuse (lib/org/delete-organization.ts) or go with the organization.
  it("knows every table that belongs to an organization", async () => {
    const goesWithIt = [
      "address_book_entry",
      "alert_deliveries",
      "alert_email_usage",
      "alert_incidents",
      "alert_methods",
      "alert_overrides",
      "alert_settings",
      "execution_quota_notifications",
      "execution_retention_progress",
      "execution_usage_periods",
      "gas_credit_allocations",
      "gas_credit_usage",
      "gas_sponsorship_monthly",
      "integrations",
      "invitation",
      "key_export_codes",
      "member",
      "organization_api_keys",
      "organization_delete_request",
      "organization_rpc_chain_policy",
      "organization_rpc_configs",
      "organization_rpc_usage_hourly",
      "organization_subscriptions",
      "organization_tokens",
      "ownership_transfer_request",
      "payg_config",
      "projects",
      "tags",
      "workflow_execution_digest_settings",
      "workflow_history",
      "workflows",
    ];
    const refuses = [
      ...Object.keys(REFUSING),
      "execution_debt",
      "organization_wallets",
      "safe_wallets",
    ];
    const rows =
      await sql`SELECT DISTINCT conrelid::regclass::text AS name FROM pg_constraint WHERE contype = 'f' AND confrelid = 'organization'::regclass`;
    expect(rows.map((row) => row.name).sort()).toEqual(
      [...goesWithIt, ...refuses].sort()
    );
  });

  it("is not deleted at once: a Safe", async () => {
    await sql`INSERT INTO safe_wallets (id, organization_id, chain_id, safe_address, owners, threshold, salt_nonce, singleton_address, factory_address)
      VALUES (${key("s")}, ${ORG}, 1, '0x1', '[]', 1, '0', 'a', 'b')`;
    await waitsFirst();
  });

  const addWallet = () =>
    sql`INSERT INTO organization_wallets (id, organization_id, user_id, email, wallet_address, is_active)
      VALUES (${`${PREFIX}w`}, ${ORG}, ${OWNER}, 'a@b.c', '0x1', false)`;

  it("is not deleted at once: an empty wallet", async () => {
    await addWallet();
    await waitsFirst();
  });

  const subscribe = (status: string, plan = "pro") =>
    sql`UPDATE organization_subscriptions SET provider_subscription_id = ${SUBSCRIPTION}, status = ${status}, plan = ${plan}, cancel_at_period_end = true WHERE organization_id = ${ORG}`;

  it.each([
    ["ours says it is open", "active", "canceled", "pro"],
    ["ours says ended, the provider does not", "canceled", "active", "free"],
    [
      "both say open though the plan reads Free",
      "past_due",
      "past_due",
      "free",
    ],
  ])("refuses a plan: %s", async (_, ours, theirs, plan) => {
    await subscribe(ours, plan);
    getSubscriptionDetails.mockResolvedValue({ status: theirs });
    await refusedWithoutCode({ status: 409, code: "organization_has_plan" });
  });

  it("refuses when the provider cannot be read", async () => {
    await subscribe("canceled");
    getSubscriptionDetails.mockRejectedValue(new Error("down"));
    await refusedWithoutCode({
      status: 503,
      code: "organization_plan_unreadable",
    });
  });

  it.each(["canceled", "incomplete_expired"])(
    "deletes with a subscription that ended (%s)",
    async (status) => {
      await subscribe(status);
      // Whoever paid once stays a customer; that alone refuses nothing.
      await sql`UPDATE organization_subscriptions SET provider_customer_id = ${key("cus")} WHERE organization_id = ${ORG}`;
      getSubscriptionDetails.mockResolvedValue({ status });
      expect(await call("POST", await codes())).toMatchObject({ status: 200 });
    }
  );

  it("asks nothing about a plan while billing is off", async () => {
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "false");
    await subscribe("active");
    expect(await call("POST", await codes())).toMatchObject({ status: 200 });
    expect(getSubscriptionDetails).not.toHaveBeenCalled();
  });

  it.each([
    ["an Admin", ADMIN],
    ["somebody else", STRANGER],
  ])("tells %s nothing but that only the Owner can", async (_, userId) => {
    await addAdmin();
    as(userId);
    await addSpendCap();
    await refusedWithoutCode({ status: 403, code: "not_owner" });
  });

  it("needs a signed-in session, past its second factor", async () => {
    as(null);
    await refusedWithoutCode({ status: 401, code: "session_required" });
    as(OWNER, { requiresMfa: true });
    await addSpendCap();
    await refusedWithoutCode({ status: 403, code: "mfa_pending" });
  });

  it("tells an Owner without an authenticator so", async () => {
    await sql`UPDATE users SET two_factor_enabled = false WHERE id = ${OWNER}`;
    await refusedWithoutCode({ status: 403, code: "mfa_not_enrolled" });
  });

  it("deletes nothing with one code, wrong codes or another's codes", async () => {
    const before = await content();
    const right = await codes();
    for (const wrong of [
      { ...right, code: "222222" },
      { ...right, emailOtp: "000000" },
      { code: right.code },
    ]) {
      expect((await call("POST", wrong)).status).toBe(401);
    }
    expect((await call("POST", await codes(), OTHER)).status).toBe(401);
    expect(await content()).toEqual(before);
    expect((await content(OTHER)).organization).toBe(1);
  });

  it.each<[string, string, () => Promise<unknown>]>([
    ["a record appears", "organization_has_records", () => addSpendCap()],
    ["somebody joins", "organization_has_members", () => addAdmin()],
    ["a wallet appears", "organization_has_wallet", () => addWallet()],
    [
      "a plan is bought",
      "organization_plan_changed",
      () =>
        sql`UPDATE organization_subscriptions SET provider_subscription_id = ${key("new")}, status = 'active' WHERE organization_id = ${ORG}`,
    ],
    [
      "the subscription opens again",
      "organization_plan_changed",
      () =>
        sql`UPDATE organization_subscriptions SET status = 'active' WHERE organization_id = ${ORG}`,
    ],
    [
      "the Owner is deactivated",
      "not_owner",
      () => sql`UPDATE users SET deactivated_at = now() WHERE id = ${OWNER}`,
    ],
    [
      "the organization is deactivated",
      "not_owner",
      () =>
        sql`UPDATE organization SET deactivated_at = now() WHERE id = ${ORG}`,
    ],
    [
      "ownership moves",
      "not_owner",
      async () => {
        await addAdmin();
        await sql`UPDATE member SET role = CASE WHEN role = 'owner' THEN 'admin' ELSE 'owner' END WHERE organization_id = ${ORG}`;
      },
    ],
  ])("changes nothing when %s at the last moment", async (_, code, change) => {
    // Ended, and the provider agrees.
    await subscribe("canceled");
    getSubscriptionDetails.mockResolvedValue({ status: "canceled" });
    const factors = await codes();
    let before: Record<string, number> = {};
    // After every check outside the transaction, before the one inside.
    const real = db.transaction.bind(db);
    const spy = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(async (run) => {
        await change();
        before = await content();
        return await real(run);
      });
    try {
      expect(await call("POST", factors)).toMatchObject({ code });
    } finally {
      spy.mockRestore();
    }
    expect(before.members).toBeGreaterThan(0);
    expect(await content()).toEqual(before);
    const entries =
      await sql`SELECT 1 FROM security_audit_log WHERE resource_id = ${ORG}`;
    expect(entries).toHaveLength(0);
  });

  it("changes nothing when the first plan is bought at the last moment", async () => {
    const factors = await codes();
    const real = db.transaction.bind(db);
    const spy = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(async (run) => {
        await sql`UPDATE organization_subscriptions SET provider_customer_id = ${key("cus")}, provider_subscription_id = ${SUBSCRIPTION}, status = 'active' WHERE organization_id = ${ORG}`;
        return await real(run);
      });
    try {
      expect(await call("POST", factors)).toMatchObject({
        code: "organization_plan_changed",
      });
    } finally {
      spy.mockRestore();
    }
    expect((await content()).organization).toBe(1);
  });

  it("waits for a plan being saved, then refuses", async () => {
    const factors = await codes();
    let commit: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const saving = sql.begin(async (tx) => {
      await tx`UPDATE organization_subscriptions SET provider_customer_id = ${key("cus")}, provider_subscription_id = ${SUBSCRIPTION}, status = 'active' WHERE organization_id = ${ORG}`;
      await held;
    });
    const deleting = call("POST", factors);
    await new Promise((resolve) => setTimeout(resolve, 300));
    commit();
    await saving;
    expect(await deleting).toMatchObject({ code: "organization_plan_changed" });
    expect((await content()).organization).toBe(1);
  });

  // The wallet's row would go with the organization: only the lock keeps it.
  it.each([
    ["organization_has_records", "organization_spend_caps"],
    ["organization_has_wallet", "organization_wallets"],
  ])(
    "waits for a row being written, then refuses (%s)",
    async (code, table) => {
      const factors = await codes();
      let commit: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        commit = resolve;
      });
      const writing = sql.begin(async (tx) => {
        await (table === "organization_wallets"
          ? tx`INSERT INTO organization_wallets (id, organization_id, user_id, email, wallet_address) VALUES (${key("w")}, ${ORG}, ${OWNER}, 'a@b.c', '0x1')`
          : tx`INSERT INTO organization_spend_caps (id, organization_id) VALUES (${key("cap")}, ${ORG})`);
        await held;
      });
      const deleting = call("POST", factors);
      await new Promise((resolve) => setTimeout(resolve, 300));
      commit();
      await writing;
      expect(await deleting).toMatchObject({ code });
      expect((await content()).members).toBe(1);
    }
  );

  it("asks the provider again after the codes", async () => {
    await subscribe("canceled");
    getSubscriptionDetails.mockResolvedValue({ status: "canceled" });
    const factors = await codes();
    getSubscriptionDetails
      .mockResolvedValueOnce({ status: "canceled" })
      .mockResolvedValueOnce({ status: "active" });
    expect(await call("POST", factors)).toMatchObject({
      code: "organization_has_plan",
    });
    expect((await content()).organization).toBe(1);
  });

  it("answers a deadlock with try again", async () => {
    const factors = await codes();
    const spy = vi
      .spyOn(db, "transaction")
      .mockRejectedValueOnce(Object.assign(new Error("x"), { code: "40P01" }));
    try {
      expect(await call("POST", factors)).toMatchObject({
        status: 409,
        code: "organization_busy",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a record in a table no check lists, and undoes everything", async () => {
    const blocker = "test_org_delete_blocker";
    await sql`DROP TABLE IF EXISTS ${sql(blocker)}`;
    await sql`CREATE TABLE ${sql(blocker)} (organization_id text REFERENCES organization (id))`;
    await sql`INSERT INTO ${sql(blocker)} VALUES (${ORG})`;
    const before = await content();
    try {
      expect(await call("POST", await codes())).toMatchObject({
        status: 409,
        code: "organization_has_records",
      });
      expect(await content()).toEqual(before);
    } finally {
      await sql`DROP TABLE ${sql(blocker)}`;
    }
  });

  it("limits how often the check can be asked for", async () => {
    for (let n = 0; n < 30; n++) {
      await call("GET");
    }
    expect(await call("GET")).toMatchObject({ status: 429 });
  });
});
