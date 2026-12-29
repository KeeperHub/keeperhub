import "dotenv/config";
import { and, eq } from "drizzle-orm";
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
const { readContents, sendOrganizationDeletedEmail } = vi.hoisted(() => ({
  readContents: vi.fn(),
  sendOrganizationDeletedEmail: vi.fn(),
}));
vi.mock("@/lib/org/delete-contents", () => ({ readContents }));
vi.mock("@/lib/email", () => ({ sendOrganizationDeletedEmail }));
const { captureMessage } = vi.hoisted(() => ({ captureMessage: vi.fn() }));
const { logSystemWarn } = vi.hoisted(() => ({ logSystemWarn: vi.fn() }));
vi.mock("@/lib/logging", async (original) => ({
  ...(await original<typeof import("@/lib/logging")>()),
  logSystemWarn,
}));
vi.mock("@sentry/nextjs", async (original) => ({
  ...(await original<typeof import("@sentry/nextjs")>()),
  captureMessage,
}));

import { POST as restore } from "@/app/api/admin/orgs/[orgId]/restore/route";
import { db } from "@/lib/db";
import { organization, workflowSchedules, workflows } from "@/lib/db/schema";
import {
  HALTED_BY_DELETE,
  releaseDeleteHalt,
  resetOrgCircuitBreaker,
  tripOrgCircuitBreaker,
} from "@/lib/execute/org-circuit-breaker";
import {
  bumpScopeEpoch,
  forgetAllScopePolicies,
  getScopePolicy,
} from "@/lib/mcp/scope-policy";
import type { DeleteContents } from "@/lib/org/delete-contents-types";
import {
  continueDelete,
  type DeleteStop,
  type StepResult,
} from "@/lib/org/delete-steps";
import { workflowExecutableConditions } from "@/lib/workflow/executable";
import { fillTable } from "./utils/fill-tables";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test-in-use-";
const ORG = `${PREFIX}org`;
const OTHER = `${PREFIX}other`;
const FLOW = `${PREFIX}flow`;
const OWNER = `${PREFIX}owner`;
const ADMIN = `${PREFIX}admin`;
const SECRET = "kha_test-admin-secret-12345";
const MINUTE = 60_000;
const mine = `${PREFIX}%`;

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
const MONEY: DeleteContents = {
  ...EMPTY,
  money: [
    {
      verdict: "blocks",
      chainId: 1,
      network: "Ethereum",
      place: "wallet",
      address: "0x1",
      symbol: "ETH",
      amount: "1",
      raw: "1000",
    },
  ],
};
const sent = (sentAt: Date): DeleteContents => ({
  ...EMPTY,
  payments: [
    {
      kind: "transaction",
      network: "Ethereum",
      hash: "0x1",
      sentAt: sentAt.toISOString(),
    },
  ],
});

describe("deleting an organization that is in use", () => {
  let sql: ReturnType<typeof postgres>;

  async function cleanup(): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`DELETE FROM security_audit_log WHERE organization_id LIKE ${mine}`;
    });
    await sql`DELETE FROM workflow_execution_logs WHERE execution_id LIKE ${mine}`;
    await sql`DELETE FROM workflow_executions WHERE id LIKE ${mine}`;
    for (const table of [
      "direct_executions",
      "mcp_oauth_refresh_tokens",
      "mcp_oauth_auth_codes",
      "mcp_scope_epochs",
      "payg_payments",
    ]) {
      await sql`DELETE FROM ${sql(table)} WHERE organization_id LIKE ${mine}`;
    }
    await sql`DELETE FROM workflows WHERE id LIKE ${mine}`;
    await sql`DELETE FROM organization WHERE id LIKE ${mine}`;
    await sql`DELETE FROM sessions WHERE user_id LIKE ${mine}`;
    await sql`DELETE FROM users WHERE id LIKE ${mine}`;
  }

  beforeAll(() => {
    assertTestDatabase(DATABASE_URL);
    sql = postgres(DATABASE_URL, { max: 2, onnotice: () => undefined });
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    forgetAllScopePolicies();
    vi.stubEnv("KH_ADMIN_SECRET", SECRET);
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "true");
    readContents.mockResolvedValue(EMPTY);
    await cleanup();
    for (const id of [OWNER, ADMIN]) {
      await sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${id}, ${`${id}@in-use.test`}, true, now(), now())`;
    }
    for (const id of [ORG, OTHER]) {
      await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${id}, 'Acme', ${id}, now())`;
      await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${`${id}-m1`}, ${id}, ${OWNER}, 'owner', now())`;
      await sql`INSERT INTO member (id, organization_id, user_id, role, mcp_max_scope, created_at) VALUES (${`${id}-m2`}, ${id}, ${ADMIN}, 'admin', 'mcp:read', now())`;
      await sql`INSERT INTO organization_subscriptions (id, organization_id, plan, status, provider_subscription_id, cancel_at_period_end) VALUES (${`${id}-s`}, ${id}, 'pro', 'active', ${`${id}-sub`}, true)`;
      await sql`INSERT INTO sessions (id, user_id, token, active_organization_id, expires_at, created_at, updated_at) VALUES (${`${id}-se`}, ${OWNER}, ${`${id}-se`}, ${id}, now() + interval '1 day', now(), now())`;
      const flow = id === ORG ? FLOW : `${id}-flow`;
      await sql`INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges, enabled, is_listed) VALUES (${flow}, 'Flow', ${OWNER}, ${id}, '[]', '[]', true, true)`;
      const base = { organization_id: id, user_id: OWNER, workflow_id: flow };
      for (const table of [
        "workflow_schedules",
        "organization_api_keys",
        "mcp_oauth_refresh_tokens",
        "mcp_oauth_auth_codes",
        "invitation",
      ]) {
        await fillTable(sql, table, {
          ...base,
          id: `${id}-${table}`,
          status: "pending",
          key_hash: `${id}-key`,
          enabled: true,
        });
      }
      await fillTable(sql, "ownership_transfer_request", {
        ...base,
        id: `${id}-tr`,
        to_member_id: `${id}-m2`,
      });
      await fillTable(sql, "organization_wallets", {
        ...base,
        id: `${id}-w`,
        wallet_address: `0x${id}`,
      });
    }
  }, 30_000);

  afterAll(async () => {
    await cleanup();
    await sql.end();
    vi.unstubAllEnvs();
  }, 30_000);

  const step = (stop: DeleteStop | null = null): Promise<StepResult> =>
    continueDelete(
      {
        organizationId: ORG,
        user: { id: OWNER, email: `${OWNER}@in-use.test` },
        metadata: {},
      },
      stop
    );

  const addRun = (id: string, status: string) =>
    sql`INSERT INTO workflow_executions (id, workflow_id, organization_id, user_id, status, started_at) VALUES (${PREFIX + id}, ${FLOW}, ${ORG}, ${OWNER}, ${status}, now() - interval '1 minute')`;

  const halt = async () =>
    (
      await sql`SELECT halted_at, halted_by, halted_reason FROM organization WHERE id = ${ORG}`
    )[0];

  /** Everything a delete touches, for one organization. */
  async function state(id: string): Promise<object> {
    const one = async (query: Promise<unknown>) => await query;
    return {
      org: await one(
        sql`SELECT name, slug, halted_at, deleted_at, deactivated_at FROM organization WHERE id = ${id}`
      ),
      members: await one(
        sql`SELECT user_id, role, mcp_max_scope FROM member WHERE organization_id = ${id} ORDER BY user_id`
      ),
      flows: await one(
        sql`SELECT id, enabled, is_listed FROM workflows WHERE organization_id = ${id}`
      ),
      schedules: await one(
        sql`SELECT s.enabled FROM workflow_schedules s JOIN workflows w ON w.id = s.workflow_id WHERE w.organization_id = ${id}`
      ),
      keys: await one(
        sql`SELECT revoked_at FROM organization_api_keys WHERE organization_id = ${id}`
      ),
      tokens: await one(
        sql`SELECT count(*)::int AS n FROM mcp_oauth_refresh_tokens WHERE organization_id = ${id}`
      ),
      codes: await one(
        sql`SELECT count(*)::int AS n FROM mcp_oauth_auth_codes WHERE organization_id = ${id}`
      ),
      invitations: await one(
        sql`SELECT status FROM invitation WHERE organization_id = ${id}`
      ),
      transfers: await one(
        sql`SELECT count(*)::int AS n FROM ownership_transfer_request WHERE organization_id = ${id}`
      ),
      sessions: await one(
        sql`SELECT active_organization_id FROM sessions WHERE id = ${`${id}-se`}`
      ),
      plan: await one(
        sql`SELECT plan, status, cancel_at_period_end FROM organization_subscriptions WHERE organization_id = ${id}`
      ),
      wallets: await one(
        sql`SELECT wallet_address FROM organization_wallets WHERE organization_id = ${id}`
      ),
    };
  }

  it("marks it, closes every door and keeps the rest", async () => {
    await addRun("done", "success");
    const other = await state(OTHER);
    const before = (await state(ORG)) as Record<string, unknown>;
    expect(await step()).toEqual({ state: "deleted" });
    expect(await state(ORG)).toEqual({
      org: [
        {
          name: "Acme",
          slug: expect.stringMatching(/^deleted-.{10,}$/),
          halted_at: expect.any(Date),
          deleted_at: expect.any(Date),
          deactivated_at: expect.any(Date),
        },
      ],
      members: [],
      flows: [{ id: FLOW, enabled: false, is_listed: false }],
      schedules: before.schedules,
      keys: [{ revoked_at: expect.any(Date) }],
      tokens: [{ n: 0 }],
      codes: [{ n: 0 }],
      invitations: [{ status: "canceled" }],
      transfers: [{ n: 0 }],
      sessions: [{ active_organization_id: null }],
      plan: before.plan,
      wallets: before.wallets,
    });
    expect(await state(OTHER)).toEqual(other);
    const to = sendOrganizationDeletedEmail.mock.calls.map(
      ([{ email }]) => email
    );
    expect(to.toSorted()).toEqual([
      `${ADMIN}@in-use.test`,
      `${OWNER}@in-use.test`,
    ]);
  });

  it("stops nothing when something already blocks", async () => {
    await addRun("queued", "pending");
    readContents.mockResolvedValue(MONEY);
    const before = await state(ORG);
    expect(await step()).toMatchObject({
      state: "blocked",
      blockers: ["money"],
    });
    expect(await state(ORG)).toEqual(before);
    const [run] =
      await sql`SELECT status FROM workflow_executions WHERE id = ${`${PREFIX}queued`}`;
    expect(run.status).toBe("pending");
  });

  it("waits for a running run, cancels the queue, then marks it", async () => {
    await addRun("queued", "pending");
    await addRun("phantom", "phantom");
    await addRun("running", "running");
    await sql`INSERT INTO workflow_execution_logs (id, execution_id, node_id, node_name, node_type, status) VALUES (${`${PREFIX}log`}, ${`${PREFIX}running`}, 'n', 'n', 'n', 'running')`;
    await fillTable(sql, "direct_executions", {
      organization_id: ORG,
      id: `${PREFIX}call`,
      status: "running",
    });
    const runs = async () =>
      Object.fromEntries(
        (
          await sql`SELECT id, status, billable FROM workflow_executions WHERE id LIKE ${mine}`
        ).map((run) => [run.id.replace(PREFIX, ""), [run.status, run.billable]])
      );

    const first = await step();
    expect(first.state).toBe("waiting");
    // The queue is cancelled only once nothing blocks any more.
    expect(await runs()).toEqual({
      queued: ["pending", true],
      phantom: ["phantom", true],
      running: ["running", true],
    });
    const { stop } = first as { stop: DeleteStop };
    expect((await halt()).halted_at).not.toBeNull();
    expect((await step(stop)).state).toBe("waiting");

    const late = {
      ...stop,
      startedAt: new Date(stop.startedAt.getTime() - 10 * MINUTE),
    };
    expect(await step(late)).toEqual({ state: "deleted" });
    expect(await runs()).toEqual({
      queued: ["cancelled", false],
      phantom: ["cancelled", false],
      running: ["cancelled", true],
    });
    const [log] =
      await sql`SELECT status FROM workflow_execution_logs WHERE id = ${`${PREFIX}log`}`;
    expect(log.status).toBe("cancelled");
    const [call] =
      await sql`SELECT status FROM direct_executions WHERE id = ${`${PREFIX}call`}`;
    expect(call.status).toBe("failed");
  });

  it("waits for a transaction just sent, and gives up after ten minutes", async () => {
    readContents.mockResolvedValue(sent(new Date(Date.now() - MINUTE)));
    const before = await state(ORG);
    const first = await step();
    expect(first.state).toBe("waiting");
    const { stop } = first as { stop: DeleteStop };
    const late = {
      ...stop,
      startedAt: new Date(stop.startedAt.getTime() - 10 * MINUTE),
    };
    expect(await step(late)).toMatchObject({
      state: "blocked",
      blockers: ["payments"],
    });
    expect(await state(ORG)).toEqual(before);
  });

  it("does not start with an older transaction still open", async () => {
    readContents.mockResolvedValue(sent(new Date(Date.now() - 11 * MINUTE)));
    expect((await step()).state).toBe("blocked");
    expect((await halt()).halted_at).toBeNull();
  });

  // Each of these happens after the stop, while the contents are read.
  it.each([
    ["money arrived", "blocked", async () => MONEY],
    [
      "the plan is turned on again",
      "changed",
      async () => {
        await sql`UPDATE organization_subscriptions SET cancel_at_period_end = false WHERE organization_id = ${ORG}`;
        return EMPTY;
      },
    ],
    [
      "the plan is no longer paid",
      "changed",
      async () => {
        await sql`UPDATE organization_subscriptions SET status = 'past_due' WHERE organization_id = ${ORG}`;
        return EMPTY;
      },
    ],
    [
      "another plan is bought",
      "changed",
      async () => {
        await sql`UPDATE organization_subscriptions SET provider_subscription_id = 'new' WHERE organization_id = ${ORG}`;
        return EMPTY;
      },
    ],
    [
      "the Owner is somebody else",
      "changed",
      async () => {
        await sql.begin(async (tx) => {
          await tx`UPDATE member SET role = 'admin' WHERE id = ${`${ORG}-m1`}`;
          await tx`UPDATE member SET role = 'owner' WHERE id = ${`${ORG}-m2`}`;
        });
        return EMPTY;
      },
    ],
    [
      "it was closed by KeeperHub",
      "changed",
      async () => {
        await sql`UPDATE organization SET deactivated_at = now() WHERE id = ${ORG}`;
        return EMPTY;
      },
    ],
  ])("undoes the stop alone when %s", async (_, expected, happens) => {
    let before: object = {};
    readContents
      .mockResolvedValueOnce(EMPTY)
      .mockImplementationOnce(async () => {
        const contents = await happens();
        before = await state(ORG);
        return contents;
      });
    expect((await step()).state).toBe(expected);
    const [{ halted_at: during }] = (before as { org: { halted_at: Date }[] })
      .org;
    expect(during).not.toBeNull();
    const now = (await state(ORG)) as { org: object[] };
    expect(now).toEqual({
      ...before,
      org: [{ ...(before as { org: object[] }).org[0], halted_at: null }],
    });
    expect(sendOrganizationDeletedEmail).not.toHaveBeenCalled();
  });

  it("undoes the stop when a step throws", async () => {
    const before = await state(ORG);
    readContents
      .mockResolvedValueOnce(EMPTY)
      .mockRejectedValueOnce(new Error("down"));
    await expect(step()).rejects.toThrow("down");
    expect(await state(ORG)).toEqual(before);
  });

  it("does not delete once somebody took the stop off", async () => {
    await addRun("running", "running");
    const { stop } = (await step()) as { stop: DeleteStop };
    await sql`UPDATE organization SET halted_at = NULL, halted_by = NULL WHERE id = ${ORG}`;
    const before = await state(ORG);
    expect(await step(stop)).toEqual({ state: "changed" });
    expect(await state(ORG)).toEqual(before);
  });

  it("does not delete when the stop is taken off at the last moment", async () => {
    readContents
      .mockResolvedValueOnce(EMPTY)
      .mockImplementationOnce(async () => {
        await sql`UPDATE organization SET halted_at = NULL, halted_by = NULL WHERE id = ${ORG}`;
        return EMPTY;
      });
    const before = await state(ORG);
    expect(await step()).toEqual({ state: "changed" });
    expect(await state(ORG)).toEqual(before);
  });

  it("leaves a stop on that somebody else set, before or during the delete", async () => {
    readContents.mockResolvedValueOnce(EMPTY).mockResolvedValueOnce(MONEY);
    await tripOrgCircuitBreaker({
      organizationId: ORG,
      reason: "incident",
      byWorkflowId: FLOW,
    });
    const set = await halt();
    expect((await step()).state).toBe("blocked");
    expect(await halt()).toEqual(set);

    await sql`UPDATE organization SET halted_at = NULL, halted_by = NULL, halted_reason = NULL WHERE id = ${ORG}`;
    readContents
      .mockResolvedValueOnce(EMPTY)
      .mockImplementationOnce(async () => {
        const trip = await tripOrgCircuitBreaker({
          organizationId: ORG,
          reason: "incident",
          byWorkflowId: FLOW,
        });
        expect(trip.tripped).toBe(true);
        return MONEY;
      });
    expect((await step()).state).toBe("blocked");
    expect(await halt()).toMatchObject({
      halted_at: expect.any(Date),
      halted_by: FLOW,
      halted_reason: "incident",
    });
  });

  it("deletes with a plan that ended meanwhile", async () => {
    readContents
      .mockResolvedValueOnce(EMPTY)
      .mockImplementationOnce(async () => {
        await sql`UPDATE organization_subscriptions SET plan = 'free', status = 'canceled', cancel_at_period_end = false WHERE organization_id = ${ORG}`;
        return EMPTY;
      });
    expect((await step()).state).toBe("deleted");
  });

  it("deletes once when two do it together", async () => {
    await addRun("running", "running");
    const { stop } = (await step()) as { stop: DeleteStop };
    await sql`UPDATE workflow_executions SET status = 'success' WHERE id LIKE ${mine}`;
    const states = (await Promise.all([step(stop), step(stop)])).map(
      (one) => one.state
    );
    expect(states.toSorted()).toEqual(["changed", "deleted"]);
    expect((await halt()).halted_at).not.toBeNull();
    const log =
      await sql`SELECT 1 FROM security_audit_log WHERE organization_id = ${ORG} AND action = 'org.deleted'`;
    expect(log).toHaveLength(1);
    expect(sendOrganizationDeletedEmail).toHaveBeenCalledTimes(2);
  });

  const askRestore = async (token = SECRET, orgId = ORG) => {
    const response = await restore(
      new Request("http://localhost", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ orgId }) }
    );
    return { status: response.status, ...(await response.json()) };
  };

  it("comes back with members, roles and short name, still stopped", async () => {
    const before = (await state(ORG)) as Record<string, unknown>;
    expect(await askRestore()).toMatchObject({ code: "not_deleted" });
    await step();
    expect((await askRestore("wrong")).status).toBe(401);
    expect(await askRestore()).toMatchObject({
      status: 200,
      slug: ORG,
      members: 2,
      membersMissing: 0,
    });
    const now = (await state(ORG)) as Record<string, unknown>;
    expect(now.members).toEqual(before.members);
    expect(now).toMatchObject({
      org: [
        {
          slug: ORG,
          deleted_at: null,
          deactivated_at: null,
          halted_at: expect.any(Date),
        },
      ],
      flows: [{ enabled: false }],
      keys: [{ revoked_at: expect.any(Date) }],
    });
    // The Owner can start it again.
    const reset = await resetOrgCircuitBreaker({
      organizationId: ORG,
      requestedByUserId: OWNER,
    });
    expect(reset).toEqual({ reset: true, wasHalted: true });
  });

  it("gets a new short name when the old one was taken", async () => {
    await step();
    await sql`UPDATE organization SET slug = ${ORG} WHERE id = ${OTHER}`;
    const { status, slug } = await askRestore();
    expect(status).toBe(200);
    expect(slug).toMatch(new RegExp(`^${ORG}-.+`));
  });

  it("does not come back without its Owner, and leaves out closed accounts", async () => {
    await step();
    await sql`UPDATE users SET deactivated_at = now() WHERE id = ${OWNER}`;
    expect(await askRestore()).toMatchObject({
      status: 409,
      code: "owner_closed",
    });
    await sql`UPDATE users SET deactivated_at = NULL WHERE id = ${OWNER}`;
    await sql`UPDATE users SET deactivated_at = now() WHERE id = ${ADMIN}`;
    expect(await askRestore()).toMatchObject({ members: 1, membersMissing: 1 });
  });

  describe("around the delete", () => {
    const epochs = async () =>
      (
        await sql`SELECT user_id, epoch FROM mcp_scope_epochs WHERE organization_id = ${ORG} ORDER BY user_id`
      ).map((row) => [row.user_id, row.epoch]);

    it("sees a raised epoch at once, also when it was read before", async () => {
      const { epoch } = await getScopePolicy(OWNER, ORG);
      await bumpScopeEpoch([OWNER], ORG);
      expect((await getScopePolicy(OWNER, ORG)).epoch).toBe(epoch + 1);
    });

    it("retires every access token, and says what was on after a restore", async () => {
      await sql`INSERT INTO mcp_scope_epochs (user_id, organization_id, epoch) VALUES (${OWNER}, ${ORG}, 4)`;
      await sql`INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges, enabled, is_listed) VALUES (${`${PREFIX}off`}, 'Off', ${OWNER}, ${ORG}, '[]', '[]', false, true)`;
      await sql`INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges, enabled, deleted_at) VALUES (${`${PREFIX}gone`}, 'Gone', ${OWNER}, ${ORG}, '[]', '[]', true, now())`;
      expect((await getScopePolicy(OWNER, ORG)).epoch).toBe(4);
      await step();
      expect(await epochs()).toEqual([
        [ADMIN, 1],
        [OWNER, 5],
      ]);
      // Not the cached one from before the delete.
      expect((await getScopePolicy(OWNER, ORG)).epoch).toBe(5);
      expect(await askRestore()).toMatchObject({
        halted: true,
        workflowsOn: [{ id: FLOW, name: "Flow" }],
        workflowsListed: expect.arrayContaining([
          { id: FLOW, name: "Flow" },
          { id: `${PREFIX}off`, name: "Off" },
        ]),
      });
      expect(await epochs()).toEqual([
        [ADMIN, 1],
        [OWNER, 5],
      ]);
      const alerts = captureMessage.mock.calls.map(([message]) => message);
      expect(alerts).toEqual([
        "High-risk security action: org.deleted",
        "High-risk security action: org.restored",
      ]);
    });

    it("runs a schedule again once the Owner turned everything on", async () => {
      const due = async () =>
        (
          await db
            .select({ id: workflows.id })
            .from(workflowSchedules)
            .innerJoin(
              workflows,
              eq(workflowSchedules.workflowId, workflows.id)
            )
            .innerJoin(
              organization,
              eq(workflows.organizationId, organization.id)
            )
            .where(
              and(
                eq(workflowSchedules.enabled, true),
                eq(workflows.organizationId, ORG),
                workflowExecutableConditions()
              )
            )
        ).length;
      expect(await due()).toBe(1);
      await step();
      expect(await due()).toBe(0);
      await askRestore();
      await sql`UPDATE workflows SET enabled = true WHERE id = ${FLOW}`;
      expect(await due()).toBe(0);
      await resetOrgCircuitBreaker({
        organizationId: ORG,
        requestedByUserId: OWNER,
      });
      expect(await due()).toBe(1);
    });

    it("keeps the reason of a stop that somebody else set", async () => {
      await tripOrgCircuitBreaker({
        organizationId: ORG,
        reason: "Incident 7",
        byWorkflowId: FLOW,
      });
      const before = await halt();
      await step();
      await askRestore();
      expect(await halt()).toEqual(before);
    });

    it("takes off only its own stop, and counts schedules from then on", async () => {
      await sql`UPDATE workflow_schedules SET updated_at = '2026-01-01' WHERE workflow_id = ${FLOW}`;
      const countedAnew = async () =>
        (
          await sql`SELECT updated_at > '2026-01-02' AS anew FROM workflow_schedules WHERE workflow_id = ${FLOW}`
        )[0].anew;
      const { haltedAt } = await tripOrgCircuitBreaker({
        organizationId: ORG,
        byWorkflowId: HALTED_BY_DELETE,
      });
      const other = new Date(haltedAt.getTime() - 1000);
      expect(await releaseDeleteHalt(ORG, other)).toBe(false);
      expect(await countedAnew()).toBe(false);
      expect(await releaseDeleteHalt(ORG, haltedAt)).toBe(true);
      expect(await countedAnew()).toBe(true);
    });

    it("writes a restore down, and knows no other organization", async () => {
      await step();
      await askRestore();
      const log =
        await sql`SELECT action FROM security_audit_log WHERE organization_id = ${ORG} ORDER BY created_at`;
      expect(log.map(({ action }) => action)).toEqual([
        "org.deleted",
        "org.restored",
      ]);
      expect(await askRestore(SECRET, `${PREFIX}none`)).toMatchObject({
        status: 404,
        code: "not_found",
      });
    });

    it("leaves the stop of a restored organization on", async () => {
      await step();
      await askRestore();
      const before = await halt();
      expect(before).toMatchObject({
        halted_at: expect.any(Date),
        halted_by: null,
        halted_reason: "Restored by KeeperHub",
      });
      readContents.mockResolvedValueOnce(EMPTY).mockResolvedValueOnce(MONEY);
      expect((await step()).state).toBe("blocked");
      expect(await halt()).toEqual(before);
    });

    it("does not cancel a running run when something blocks", async () => {
      await addRun("running", "running");
      const { stop } = (await step()) as { stop: DeleteStop };
      readContents.mockResolvedValue(MONEY);
      const late = {
        ...stop,
        startedAt: new Date(stop.startedAt.getTime() - 10 * MINUTE),
      };
      expect((await step(late)).state).toBe("blocked");
      const [run] =
        await sql`SELECT status FROM workflow_executions WHERE id = ${`${PREFIX}running`}`;
      expect(run.status).toBe("running");
    });

    it.each([
      ["money arrives", MONEY],
      ["a network does not answer", { ...EMPTY, unreadableNetworks: ["Base"] }],
    ])(
      "keeps the queue and its payments when %s after the stop",
      async (_, then) => {
        await addRun("queued", "pending");
        await fillTable(sql, "payg_payments", {
          id: `${PREFIX}pay`,
          organization_id: ORG,
          execution_id: `${PREFIX}queued`,
          status: "settled",
        });
        readContents.mockResolvedValueOnce(EMPTY).mockResolvedValueOnce(then);
        expect((await step()).state).toBe("blocked");
        expect((await halt()).halted_at).toBeNull();
        const [run] =
          await sql`SELECT status, billable FROM workflow_executions WHERE id = ${`${PREFIX}queued`}`;
        expect(run).toEqual({ status: "pending", billable: true });
        const [payment] =
          await sql`SELECT status FROM payg_payments WHERE id = ${`${PREFIX}pay`}`;
        expect(payment.status).toBe("settled");
      }
    );

    it("keeps the queue when the stop is taken off while it reads", async () => {
      await addRun("queued", "pending");
      readContents
        .mockResolvedValueOnce(EMPTY)
        .mockImplementationOnce(async () => {
          await sql`UPDATE organization SET halted_at = NULL WHERE id = ${ORG}`;
          return EMPTY;
        });
      expect((await step()).state).toBe("changed");
      const [run] =
        await sql`SELECT status FROM workflow_executions WHERE id = ${`${PREFIX}queued`}`;
      expect(run.status).toBe("pending");
    });

    const untouchedQueue = async () => {
      const [run] =
        await sql`SELECT status, billable FROM workflow_executions WHERE id = ${`${PREFIX}queued`}`;
      const [payment] =
        await sql`SELECT status FROM payg_payments WHERE id = ${`${PREFIX}pay`}`;
      expect([run.status, run.billable, payment.status]).toEqual([
        "pending",
        true,
        "settled",
      ]);
    };
    const owedLogs = (): number =>
      logSystemWarn.mock.calls.filter(([, text]) => /is owed/.test(text))
        .length;
    const queuePaidRun = async () => {
      await addRun("queued", "pending");
      await fillTable(sql, "payg_payments", {
        id: `${PREFIX}pay`,
        organization_id: ORG,
        execution_id: `${PREFIX}queued`,
        status: "settled",
      });
    };

    it.each<[string, () => Promise<unknown>]>([
      [
        "the Owner changes",
        () =>
          sql`UPDATE member SET role = CASE role WHEN 'owner' THEN 'admin' ELSE 'owner' END WHERE organization_id = ${ORG}`,
      ],
      [
        "the Owner is deactivated",
        () => sql`UPDATE users SET deactivated_at = now() WHERE id = ${OWNER}`,
      ],
      [
        "the plan changes",
        () =>
          sql`UPDATE organization_subscriptions SET cancel_at_period_end = false WHERE organization_id = ${ORG}`,
      ],
    ])("cancels no run when %s during the wait", async (_, change) => {
      await queuePaidRun();
      await addRun("running", "running");
      const { stop } = (await step()) as { stop: DeleteStop };
      // Also at the end of the wait, when running runs would be cancelled.
      const late = {
        ...stop,
        startedAt: new Date(stop.startedAt.getTime() - 10 * MINUTE),
      };
      readContents.mockImplementationOnce(async () => {
        await change();
        return EMPTY;
      });
      expect(await step(late)).toEqual({ state: "changed" });
      await untouchedQueue();
      const [run] =
        await sql`SELECT status FROM workflow_executions WHERE id = ${`${PREFIX}running`}`;
      expect(run.status).toBe("running");
      expect((await halt()).halted_at).toBeNull();
    });

    it("waits when a run starts while it reads, and cancels nothing", async () => {
      await queuePaidRun();
      readContents
        .mockResolvedValueOnce(EMPTY)
        .mockImplementationOnce(async () => {
          await addRun("running", "running");
          return EMPTY;
        });
      expect((await step()).state).toBe("waiting");
      await untouchedQueue();
      expect((await halt()).halted_at).not.toBeNull();
    });

    it("undoes the whole last step when a queued run starts in it", async () => {
      await queuePaidRun();
      await addRun("second", "pending");
      const before = await state(ORG);
      const result = await meanwhile(
        (tx) =>
          tx`UPDATE workflow_executions SET status = 'running' WHERE id = ${`${PREFIX}second`}`,
        async () => undefined
      );
      expect(result.state).toBe("waiting");
      await untouchedQueue();
      expect(owedLogs()).toBe(0);
      const { org, ...rest } = before as { org: object };
      expect(await state(ORG)).toMatchObject(rest);
      expect((await halt()).halted_at).not.toBeNull();
    });

    // Each holds what the other wants; Postgres ends the one that waited first.
    it("waits and cancels nothing when the database undoes the step", async () => {
      await queuePaidRun();
      const result = await meanwhile(
        (tx) =>
          tx`SELECT 1 FROM workflow_executions WHERE id = ${`${PREFIX}queued`} FOR UPDATE`,
        (tx) => tx`UPDATE organization SET name = name WHERE id = ${ORG}`
      );
      expect(result.state).toBe("waiting");
      await untouchedQueue();
      expect((await halt()).halted_at).not.toBeNull();
    });

    it("fails, and takes the stop off, when the last step breaks", async () => {
      await queuePaidRun();
      await sql`CREATE FUNCTION test_in_use_break() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''broken''; END'`;
      await sql`CREATE TRIGGER test_in_use_break BEFORE UPDATE OF deleted_at ON organization FOR EACH ROW EXECUTE FUNCTION test_in_use_break()`;
      try {
        await expect(step()).rejects.toThrow();
      } finally {
        await sql`DROP FUNCTION test_in_use_break CASCADE`;
      }
      await untouchedQueue();
      expect(owedLogs()).toBe(0);
      expect((await halt()).halted_at).toBeNull();
    });

    it("waits for an API call that is running", async () => {
      await fillTable(sql, "direct_executions", {
        organization_id: ORG,
        id: `${PREFIX}call`,
        status: "running",
      });
      expect((await step()).state).toBe("waiting");
    });

    it("blocks at once when an old transaction shows up after the stop", async () => {
      readContents
        .mockResolvedValueOnce(EMPTY)
        .mockResolvedValueOnce(sent(new Date(Date.now() - 11 * MINUTE)));
      expect((await step()).state).toBe("blocked");
    });

    it("owes back what was paid for a run that never started", async () => {
      await addRun("queued", "pending");
      await fillTable(sql, "payg_payments", {
        id: `${PREFIX}pay`,
        organization_id: ORG,
        execution_id: `${PREFIX}queued`,
        status: "settled",
      });
      await step();
      const [payment] =
        await sql`SELECT status FROM payg_payments WHERE id = ${`${PREFIX}pay`}`;
      expect(payment.status).toBe("refund_due");
      expect(owedLogs()).toBe(1);
    });

    it("leaves alone what was settled before", async () => {
      await sql`UPDATE invitation SET status = 'accepted' WHERE organization_id = ${ORG}`;
      await sql`UPDATE organization_api_keys SET revoked_at = '2026-01-02' WHERE organization_id = ${ORG}`;
      await sql`UPDATE workflows SET share_execution_status = true WHERE id = ${FLOW}`;
      const { keys } = (await state(ORG)) as { keys: object[] };
      await step();
      expect(await state(ORG)).toMatchObject({
        invitations: [{ status: "accepted" }],
        keys,
      });
      const [flow] =
        await sql`SELECT share_execution_status AS shared FROM workflows WHERE id = ${FLOW}`;
      expect(flow.shared).toBe(false);
    });

    it("is deleted also when no email can be sent, and names the last day", async () => {
      sendOrganizationDeletedEmail.mockRejectedValue(new Error("down"));
      expect((await step()).state).toBe("deleted");
      const [{ deletedAt, restorableUntil }] =
        sendOrganizationDeletedEmail.mock.calls[0];
      expect(restorableUntil.getTime() - deletedAt.getTime()).toBe(
        30 * 24 * 60 * MINUTE
      );
    });

    it("restores from the newest delete, and not without a record", async () => {
      await step();
      await askRestore();
      await sql`DELETE FROM member WHERE organization_id = ${ORG} AND user_id = ${ADMIN}`;
      await sql`UPDATE organization SET halted_at = NULL WHERE id = ${ORG}`;
      await step();
      expect(await askRestore()).toMatchObject({ members: 1 });

      await sql`UPDATE organization SET halted_at = NULL WHERE id = ${ORG}`;
      await step();
      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = 'replica'`;
        await tx`DELETE FROM security_audit_log WHERE organization_id = ${ORG}`;
      });
      expect(await askRestore()).toMatchObject({
        status: 409,
        code: "no_record",
      });
    });

    /** Does something in another transaction that ends while the delete waits for it. */
    async function meanwhile(
      first: (tx: postgres.TransactionSql) => Promise<unknown>,
      then: (tx: postgres.TransactionSql) => Promise<unknown>
    ): Promise<StepResult> {
      const other = postgres(DATABASE_URL, { max: 1 });
      try {
        const locked = Promise.withResolvers<void>();
        const go = Promise.withResolvers<void>();
        const working = other.begin(async (tx) => {
          await first(tx);
          locked.resolve();
          await go.promise;
          await then(tx);
        });
        await locked.promise;
        const deleting = step();
        await vi.waitFor(async () => {
          const waiting =
            await sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          expect(waiting.length).toBeGreaterThan(0);
        }, 5000);
        go.resolve();
        await working;
        return await deleting;
      } finally {
        await other.end();
      }
    }

    // Leaving locks its own row and then the tokens.
    it("waits for a member who is leaving at that moment", async () => {
      const result = await meanwhile(
        (tx) => tx`DELETE FROM member WHERE id = ${`${ORG}-m2`}`,
        (tx) =>
          tx`DELETE FROM mcp_oauth_refresh_tokens WHERE organization_id = ${ORG}`
      );
      expect(result.state).toBe("deleted");
    });

    it("does not cancel a run that ended at that moment", async () => {
      await addRun("queued", "pending");
      const result = await meanwhile(
        (tx) =>
          tx`UPDATE workflow_executions SET status = 'success' WHERE id = ${`${PREFIX}queued`}`,
        async () => undefined
      );
      expect(result.state).toBe("deleted");
      const [run] =
        await sql`SELECT status FROM workflow_executions WHERE id = ${`${PREFIX}queued`}`;
      expect(run.status).toBe("success");
    });
  });
});
