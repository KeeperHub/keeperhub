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
const { logSystemError } = vi.hoisted(() => ({ logSystemError: vi.fn() }));
vi.mock("@/lib/logging", async (original) => ({
  ...(await original<typeof import("@/lib/logging")>()),
  logSystemError,
}));

import { POST as restore } from "@/app/api/admin/orgs/[orgId]/restore/route";
import { eraseDeletedOrganizations } from "@/lib/org/erase-organization";
import {
  ERASED_BY_ORGANIZATION,
  ERASED_BY_RUN,
  ERASED_BY_WALLET,
  ERASED_BY_WORKFLOW,
  ERASED_UNLESS_PAID,
  ERASED_WITH_PARENT,
  KEPT,
  NOT_OF_AN_ORGANIZATION,
} from "@/lib/org/erase-plan";
import { fillEmptyColumns, fillTable } from "./utils/fill-tables";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test-erase-";
const ORG = `${PREFIX}org`;
const OTHER = `${PREFIX}other`;
const USER = `${PREFIX}user`;
const SECRET = "kha_test-admin-secret-12345";
const DAY = 24 * 60 * 60 * 1000;
const DELETED_AT = new Date("2027-01-10T12:00:00Z");
const daysAfter = (days: number) => new Date(DELETED_AT.getTime() + days * DAY);
const mine = `${PREFIX}%`;

const BY_ORGANIZATION = ERASED_BY_ORGANIZATION.filter(
  // They need a member or an incident, added below.
  (table) => !["alert_deliveries", "ownership_transfer_request"].includes(table)
);

describe("erasing a deleted organization", () => {
  let sql: ReturnType<typeof postgres>;

  async function cleanup(): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`DELETE FROM security_audit_log WHERE organization_id LIKE ${mine}`;
    });
    for (const table of ["workflow_execution_logs", "feedback"]) {
      await sql`DELETE FROM ${sql(table)} WHERE execution_id LIKE ${mine}`;
    }
    await sql`DELETE FROM workflow_executions WHERE id LIKE ${mine}`;
    await sql`DELETE FROM alert_queue WHERE workflow_id LIKE ${mine}`;
    await sql`DELETE FROM workflow_payments WHERE workflow_id LIKE ${mine}`;
    for (const table of [
      "direct_executions",
      "idempotency_records",
      "organization_spend_caps",
      "org_value_reservations",
      "mcp_oauth_refresh_tokens",
      "mcp_oauth_auth_codes",
      "mcp_oauth_clients",
      "mcp_scope_epochs",
      "execution_debt",
      "execution_usage_periods",
      "overage_billing_records",
    ]) {
      await sql`DELETE FROM ${sql(table)} WHERE organization_id LIKE ${mine}`;
    }
    for (const table of ERASED_BY_WALLET) {
      await sql`DELETE FROM ${sql(table)} WHERE wallet_address LIKE ${`0x${mine}`}`;
    }
    await sql`DELETE FROM workflows WHERE id LIKE ${mine}`;
    await sql`DELETE FROM organization WHERE id LIKE ${mine}`;
    await sql`DELETE FROM users WHERE id LIKE ${mine}`;
  }

  /** One row in every table, and a run that was paid for next to one that was not. */
  async function fill(id: string): Promise<void> {
    const wallet = `0x${id}`;
    const flow = `${id}-flow`;
    const paidFlow = `${id}-paid-flow`;
    const base = { organization_id: id, user_id: USER };
    await sql`INSERT INTO organization (id, name, slug, metadata, created_at) VALUES (${id}, 'Acme', ${id}, 'private', now())`;
    for (const workflow of [flow, paidFlow]) {
      await sql`INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges, listed_slug)
        VALUES (${workflow}, 'Secret plan', ${USER}, ${id}, '[{"secret":1}]', '[]', ${workflow})`;
    }
    await fillTable(sql, "organization_wallets", {
      ...base,
      id: `${id}-w`,
      wallet_address: wallet,
    });
    for (const table of BY_ORGANIZATION) {
      await fillTable(sql, table, {
        ...base,
        id: `${id}-${table}`,
        role: "owner",
        workflow_id: flow,
        ...(table === "organization_delete_request" && { status: "deleted" }),
      });
    }
    await fillTable(sql, "alert_deliveries", {
      ...base,
      id: `${id}-d`,
      incident_id: `${id}-alert_incidents`,
    });
    await fillTable(sql, "ownership_transfer_request", {
      ...base,
      id: `${id}-t`,
      to_member_id: `${id}-member`,
    });
    for (const table of ERASED_BY_WALLET) {
      await fillTable(sql, table, { ...base, wallet_address: wallet });
    }
    for (const [run, workflow] of [
      [`${id}-run`, flow],
      [`${id}-paid-run`, paidFlow],
      [`${id}-sold-run`, paidFlow],
    ]) {
      await sql`INSERT INTO workflow_executions (id, workflow_id, organization_id, user_id, status, input, output, triggered_by_ip, started_at)
        VALUES (${run}, ${workflow}, ${id}, ${USER}, 'success', '{"a":1}', '{"b":2}', '1.2.3.4', ${DELETED_AT})`;
      for (const table of ERASED_BY_RUN) {
        await fillTable(sql, table, {
          ...base,
          id: `${run}-${table}`,
          execution_id: run,
        });
      }
    }
    for (const workflow of [flow, paidFlow]) {
      for (const table of ERASED_BY_WORKFLOW) {
        if (table === "workflow_public_tags") {
          continue;
        }
        await sql`DELETE FROM ${sql(table)} WHERE workflow_id = ${workflow}`;
        await fillTable(sql, table, {
          ...base,
          id: `${workflow}-${table}`,
          workflow_id: workflow,
          execution_id: workflow === flow ? `${id}-run` : `${id}-paid-run`,
        });
      }
    }
    for (const call of ["call", "paid-call"]) {
      await fillTable(sql, "direct_executions", {
        ...base,
        id: `${id}-${call}`,
        input: sql.json({ secret: 1 }),
      });
    }
    for (const run of ["paid-run", "paid-call"]) {
      await fillTable(sql, "payg_payments", {
        ...base,
        id: `${id}-p-${run}`,
        execution_id: `${id}-${run}`,
        status: "settled",
      });
    }
    await fillTable(sql, "workflow_payments", {
      id: `${id}-sale`,
      workflow_id: paidFlow,
      execution_id: `${id}-sold-run`,
      payment_hash: `${id}-sale`,
      amount_usdc: "1",
    });
    await fillTable(sql, "organization_subscriptions", base);
  }

  beforeAll(() => {
    assertTestDatabase(DATABASE_URL);
    sql = postgres(DATABASE_URL, { max: 2, onnotice: () => undefined });
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("KH_ADMIN_SECRET", SECRET);
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "true");
    await cleanup();
    await sql`INSERT INTO users (id, name, email, created_at, updated_at) VALUES (${USER}, 'Ada', 'ada@erase.test', now(), now())`;
    await fill(ORG);
    await fill(OTHER);
    await sql`INSERT INTO security_audit_log (id, organization_id, auth_method, action) VALUES (${`${PREFIX}log`}, ${ORG}, 'session', 'workflow.created')`;
    await sql`UPDATE organization SET deleted_at = ${DELETED_AT}, deactivated_at = ${DELETED_AT}, slug = 'deleted-erase-test' WHERE id = ${ORG}`;
  }, 30_000);

  afterAll(async () => {
    await cleanup();
    await sql.end();
    vi.unstubAllEnvs();
  }, 30_000);

  const eraseAt = async (days: number) =>
    (await eraseDeletedOrganizations(daysAfter(days))).filter(
      ({ organizationId }) => organizationId.startsWith(PREFIX)
    );

  /** How many rows of every table belong to the organization. */
  async function rows(id: string): Promise<Record<string, number>> {
    const found: Record<string, number> = {};
    const add = async (table: string, column: string, value: string) => {
      const [{ n }] =
        await sql`SELECT count(*)::int AS n FROM ${sql(table)} WHERE ${sql(column)} LIKE ${value}`;
      found[table] = n;
    };
    for (const table of ERASED_BY_ORGANIZATION) {
      await add(table, "organization_id", id);
    }
    for (const table of ERASED_BY_WORKFLOW) {
      await add(table, "workflow_id", `${id}-%`);
    }
    for (const table of ERASED_BY_RUN) {
      await add(table, "execution_id", `${id}-%`);
    }
    for (const table of ERASED_BY_WALLET) {
      await add(table, "wallet_address", `0x${id}`);
    }
    for (const table of ERASED_UNLESS_PAID) {
      await add(table, "id", `${id}-%`);
    }
    return found;
  }

  it("knows every table", async () => {
    const all =
      await sql`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`;
    const listed = [
      ...ERASED_BY_ORGANIZATION,
      ...ERASED_BY_WORKFLOW,
      ...ERASED_BY_RUN,
      ...ERASED_UNLESS_PAID,
      ...ERASED_BY_WALLET,
      ...ERASED_WITH_PARENT,
      ...Object.keys(KEPT),
      ...NOT_OF_AN_ORGANIZATION,
    ];
    expect(listed.toSorted()).toEqual(all.map(({ name }) => name).toSorted());
  });

  it("erases everything of that organization alone, once", async () => {
    const other = await rows(OTHER);
    const before = await rows(ORG);
    // Every table had something to erase.
    expect(Object.entries(before).filter(([, n]) => n === 0)).toEqual([
      ["workflow_public_tags", 0],
    ]);

    expect(await eraseAt(35)).toEqual([
      { organizationId: ORG, result: "erased" },
    ]);
    const left = Object.entries(await rows(ORG)).filter(([, n]) => n > 0);
    expect(Object.fromEntries(left)).toEqual({
      direct_executions: 1,
      workflow_executions: 2,
      workflows: 1,
    });
    expect(await rows(OTHER)).toEqual(other);
    expect(logSystemError).not.toHaveBeenCalled();

    const [org] =
      await sql`SELECT name, slug, metadata, erased_at FROM organization WHERE id = ${ORG}`;
    expect(org).toMatchObject({
      name: "Acme",
      slug: "deleted-erase-test",
      metadata: null,
    });
    expect(org.erased_at).not.toBeNull();
    const log =
      await sql`SELECT action FROM security_audit_log WHERE organization_id = ${ORG} ORDER BY action`;
    expect(log.map(({ action }) => action)).toEqual([
      "org.erased",
      "workflow.created",
    ]);
    expect(await eraseAt(36)).toEqual([]);
  });

  it("keeps wallet and bills, and only the bare rows a payment refers to", async () => {
    const kept = {
      organization: [ORG],
      workflows: [`${ORG}-paid-flow`],
      workflow_executions: [`${ORG}-paid-run`, `${ORG}-sold-run`],
      direct_executions: [`${ORG}-paid-call`],
      workflow_payments: [`${ORG}-sale`],
    };
    const billing = {
      workflow_executions: ["error_category", "error_type", "error_code"],
      direct_executions: ["transaction_hash", "network"],
    } as Record<string, string[]>;
    for (const [table, ids] of Object.entries(kept)) {
      for (const id of ids) {
        await fillEmptyColumns(sql, table, id);
      }
    }
    await sql`UPDATE workflow_executions SET transaction_hashes = '[{"hash":"0x1","chainId":1,"nodeId":"n","nodeName":"Secret"}]' WHERE id = ${`${ORG}-paid-run`}`;
    await sql`UPDATE direct_executions SET receipts = '[{"secret":1}]' WHERE id = ${`${ORG}-paid-call`}`;
    expect((await eraseAt(35))[0].result).toBe("erased");

    const left: Record<string, unknown> = {};
    for (const [table, ids] of Object.entries(kept)) {
      const found =
        await sql`SELECT * FROM ${sql(table)} WHERE id IN ${sql(ids)} ORDER BY id`;
      expect([table, found.length]).toEqual([table, ids.length]);
      left[table] = [
        ...new Set(
          found.flatMap((row) =>
            Object.entries(row)
              .filter(([, value]) => JSON.stringify(value)?.match(/secret/i))
              .map(([name]) => name)
          )
        ),
      ].filter((name) => !billing[table]?.includes(name));
    }
    // What stays says who paid, for what kind of run, and in which transaction.
    expect(left).toEqual({
      organization: [],
      workflows: [],
      workflow_executions: [
        "total_steps",
        "trigger_source",
        "triggered_by_credential_type",
      ],
      direct_executions: [
        "gas_used_wei",
        "gas_price_wei",
        "estimated_cost_usd",
        "value_wei",
        "value_lamports",
        "rpc_origin",
      ],
      workflow_payments: ["payer_address"],
    });
    const [run] =
      await sql`SELECT transaction_hashes FROM workflow_executions WHERE id = ${`${ORG}-paid-run`}`;
    expect(run.transaction_hashes).toEqual([{ hash: "0x1", chainId: 1 }]);
    for (const table of [
      "organization_wallets",
      "payg_payments",
      "organization_subscriptions",
    ]) {
      const rowsKept =
        await sql`SELECT 1 FROM ${sql(table)} WHERE organization_id = ${ORG}`;
      expect([table, rowsKept.length > 0]).toEqual([table, true]);
    }
  });

  it("erases the engine's copy of the runs too", async ({ skip }) => {
    const [{ found }] =
      await sql`SELECT to_regclass('workflow.workflow_waits') IS NOT NULL AS found`;
    if (!found) {
      skip();
    }
    const engineRuns = async () =>
      (
        await sql`SELECT id FROM workflow.workflow_runs WHERE id LIKE ${mine} ORDER BY id`
      ).map(({ id }) => id);
    await sql`DELETE FROM workflow.workflow_runs WHERE id LIKE ${mine}`;
    for (const run of [`${ORG}-run`, `${ORG}-paid-run`, `${OTHER}-run`]) {
      await sql`INSERT INTO workflow.workflow_runs (id, deployment_id, status, name) VALUES (${run}, 'd', 'completed', 'n')`;
      await sql`UPDATE workflow_executions SET run_id = ${run} WHERE id = ${run}`;
    }
    expect((await eraseAt(35))[0].result).toBe("erased");
    expect(await engineRuns()).toEqual([`${OTHER}-run`]);
    await sql`DELETE FROM workflow.workflow_runs WHERE id LIKE ${mine}`;
  });

  it("erases nothing on day 29", async () => {
    const before = await rows(ORG);
    expect(await eraseAt(29)).toEqual([]);
    expect(await rows(ORG)).toEqual(before);
  });

  it.each([
    [
      "the month is not counted",
      "month not counted yet",
      () =>
        sql`UPDATE organization SET deleted_at = '2027-01-01T00:30:00Z', deactivated_at = now() WHERE id = ${ORG}`,
      // 1 January plus 30 days is still January.
      new Date("2027-01-31T12:00:00Z"),
    ],
    [
      "the subscription is open",
      "subscription still open",
      () =>
        sql`UPDATE organization_subscriptions SET provider_subscription_id = 's', status = 'active' WHERE organization_id = ${ORG}`,
      daysAfter(35),
    ],
    [
      "a payment is not settled",
      "payment not settled",
      () =>
        sql`UPDATE payg_payments SET status = 'pending' WHERE organization_id = ${ORG}`,
      daysAfter(35),
    ],
    [
      "extra usage is not charged",
      "extra usage not charged yet",
      () => sql`INSERT INTO overage_billing_records (id, organization_id, period_start, period_end, execution_limit, total_executions, overage_count, overage_rate_cents, total_charge_cents, status)
        VALUES (${`${PREFIX}ov`}, ${ORG}, now(), now(), 1, 2, 1, 1, 1, 'failed')`,
      daysAfter(35),
    ],
  ])("waits while %s", async (_, reason, given, now) => {
    await given();
    const before = await rows(ORG);
    const results = await eraseDeletedOrganizations(now);
    expect(results.find((one) => one.organizationId === ORG)).toEqual({
      organizationId: ORG,
      result: "waiting",
      reason,
    });
    expect(await rows(ORG)).toEqual(before);
  });

  it("waits while a debt is not paid", async () => {
    await sql`INSERT INTO overage_billing_records (id, organization_id, period_start, period_end, execution_limit, total_executions, overage_count, overage_rate_cents, total_charge_cents, status, provider_invoice_id)
      VALUES (${`${PREFIX}ov`}, ${ORG}, now(), now(), 1, 2, 1, 1, 1, 'billed', 'in_1')`;
    await sql`INSERT INTO execution_debt (id, organization_id, overage_record_id, debt_executions, enforced_at) VALUES (${`${PREFIX}debt`}, ${ORG}, ${`${PREFIX}ov`}, 1, now())`;
    expect(await eraseAt(35)).toEqual([
      { organizationId: ORG, result: "waiting", reason: "debt not paid" },
    ]);
    await sql`UPDATE execution_debt SET status = 'cleared' WHERE organization_id = ${ORG}`;
    expect((await eraseAt(35))[0].result).toBe("erased");
  });

  const addCharge = (
    status: string,
    invoice: string | null = null,
    start = "2027-01-05"
  ) =>
    sql`INSERT INTO overage_billing_records (id, organization_id, period_start, period_end, execution_limit, total_executions, overage_count, overage_rate_cents, total_charge_cents, status, provider_invoice_id)
      VALUES (${`${PREFIX}ov`}, ${ORG}, ${start}, '2027-02-05', 1, 2, 1, 1, 1, ${status}, ${invoice})`;
  const setPeriod = (status: string, end = "2027-02-05") =>
    sql`UPDATE organization_subscriptions SET provider_subscription_id = 's', status = ${status}, current_period_start = '2027-01-05', current_period_end = ${end} WHERE organization_id = ${ORG}`;

  it.each([
    ["is counted", () => addUsage(), "erased"],
    ["is charged", () => addCharge("billed", "in_1"), "erased"],
    ["is charged on no invoice", () => addCharge("billed"), "waiting"],
    ["is being charged", () => addCharge("pending"), "waiting"],
    ["was never counted", () => Promise.resolve(), "waiting"],
  ])("with a last paid period that %s", async (_, given, result) => {
    await setPeriod("canceled");
    await given();
    expect((await eraseAt(35))[0].result).toBe(result);
  });
  const addUsage = (start = "2027-01-05") =>
    fillTable(sql, "execution_usage_periods", {
      id: `${PREFIX}usage`,
      organization_id: ORG,
      period_start: new Date(`${start}T00:00:00Z`),
      period_end: new Date("2027-02-05T00:00:00Z"),
      source: "subscription",
    });

  it("does not ask for a period that ended before the delete", async () => {
    await setPeriod("canceled", "2027-01-08");
    expect((await eraseAt(35))[0].result).toBe("erased");
  });

  it("does not take an older period for the last one", async () => {
    await setPeriod("canceled");
    await addUsage("2026-12-05");
    await addCharge("billed", "in_1", "2026-12-05");
    expect((await eraseAt(35))[0]).toMatchObject({
      reason: "last period not counted yet",
    });
  });

  it("clears what was sold without a run, and keeps its bare workflow", async () => {
    await fillTable(sql, "workflow_payments", {
      id: `${ORG}-calldata`,
      workflow_id: `${ORG}-flow`,
      payment_hash: `${ORG}-calldata`,
      amount_usdc: "1",
      deliverable: sql.json({ data: "0xsecret" }),
    });
    expect((await eraseAt(35))[0].result).toBe("erased");
    const [sale] =
      await sql`SELECT deliverable, amount_usdc FROM workflow_payments WHERE id = ${`${ORG}-calldata`}`;
    expect(sale).toEqual({ deliverable: null, amount_usdc: "1" });
    const flows =
      await sql`SELECT id, name, nodes FROM workflows WHERE organization_id = ${ORG} ORDER BY id`;
    expect(flows).toEqual([
      { id: `${ORG}-flow`, name: "Erased", nodes: [] },
      { id: `${ORG}-paid-flow`, name: "Erased", nodes: [] },
    ]);
  });

  it("keeps the workflow of a sale that holds nothing to clear", async () => {
    await fillTable(sql, "workflow_payments", {
      id: `${ORG}-bare`,
      workflow_id: `${ORG}-flow`,
      payment_hash: `${ORG}-bare`,
      amount_usdc: "1",
    });
    expect((await eraseAt(35))[0].result).toBe("erased");
    const [{ n }] =
      await sql`SELECT count(*)::int AS n FROM workflows WHERE id = ${`${ORG}-flow`}`;
    expect(n).toBe(1);
  });

  // One of the two charges; the other one stays paid.
  const oweCredit = (id = ORG) =>
    sql`UPDATE payg_payments SET status = 'refund_due', amount_raw = '50000' WHERE id = ${`${id}-p-paid-run`}`;
  const charges = async (id = ORG) =>
    Object.fromEntries(
      (
        await sql`SELECT id, status FROM payg_payments WHERE organization_id = ${id}`
      ).map((row) => [row.id.replace(`${id}-p-`, ""), row.status])
    );
  const closedEntries = () =>
    sql`SELECT organization_id, metadata FROM security_audit_log WHERE organization_id IN (${ORG}, ${OTHER}) AND action = 'org.credit_closed'`;
  const OWED = { "paid-run": "refund_due", "paid-call": "settled" };

  it.each(["true", "false"])(
    "closes only what it owes this organization, with billing %s",
    async (billing) => {
      vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", billing);
      await oweCredit();
      await oweCredit(OTHER);
      expect(await eraseAt(29)).toEqual([]);
      expect(await charges()).toEqual(OWED);
      expect((await eraseAt(35))[0].result).toBe("erased");
      expect(await charges()).toEqual({ ...OWED, "paid-run": "closed" });
      expect(await charges(OTHER)).toEqual(OWED);
      expect([...(await closedEntries())]).toEqual([
        {
          organization_id: ORG,
          metadata: { payments: [`${ORG}-p-paid-run`], totalRaw: "50000" },
        },
      ]);
    }
  );

  it("keeps what KeeperHub owes while another bill is open", async () => {
    await oweCredit();
    await addCharge("failed");
    expect((await eraseAt(35))[0]).toMatchObject({
      reason: "extra usage not charged yet",
    });
    expect(await charges()).toEqual(OWED);
    expect(await closedEntries()).toHaveLength(0);
  });

  it("clears a kept row that is only filled in one place", async () => {
    await eraseAt(35);
    await sql`UPDATE organization SET erased_at = NULL WHERE id = ${ORG}`;
    const secret = sql.json([{ hash: "0x1", nodeName: "secret" }]);
    await sql`UPDATE workflows SET edges = ${secret} WHERE organization_id = ${ORG}`;
    await sql`UPDATE direct_executions SET receipts = ${secret} WHERE organization_id = ${ORG}`;
    await sql`UPDATE workflow_executions SET transaction_hashes = ${secret} WHERE organization_id = ${ORG}`;
    expect((await eraseAt(36))[0].result).toBe("erased");
    const [filled] = await sql`SELECT
      (SELECT count(*)::int FROM workflows WHERE organization_id = ${ORG} AND edges::text LIKE '%secret%') AS flows,
      (SELECT count(*)::int FROM direct_executions WHERE organization_id = ${ORG} AND receipts::text LIKE '%secret%') AS calls,
      (SELECT count(*)::int FROM workflow_executions WHERE organization_id = ${ORG} AND transaction_hashes::text LIKE '%secret%') AS runs`;
    expect(filled).toEqual({ flows: 0, calls: 0, runs: 0 });
  });

  it("does not wait for the end of the month in a test environment", async () => {
    vi.stubEnv("ORG_DELETE_KEPT_MINUTES", "60");
    expect((await eraseAt(1))[0].result).toBe("erased");
    vi.stubEnv("ORG_DELETE_KEPT_MINUTES", "");
  });

  it("asks nothing about a plan when there is no billing", async () => {
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "false");
    await setPeriod("active");
    expect((await eraseAt(35))[0].result).toBe("erased");
  });

  it("waits two days after the month before it erases", async () => {
    await sql`UPDATE organization SET deleted_at = '2027-01-01T12:00:00Z', deactivated_at = now() WHERE id = ${ORG}`;
    const at = async (now: string) =>
      (await eraseDeletedOrganizations(new Date(now))).find(
        (one) => one.organizationId === ORG
      );
    expect(await at("2027-02-02T23:00:00Z")).toMatchObject({
      reason: "month not counted yet",
    });
    expect(await at("2027-02-03T01:00:00Z")).toMatchObject({
      result: "erased",
    });
  });

  it("asks for a person when it waits too long, but not for a paid period", async () => {
    await addCharge("failed");
    await eraseAt(43);
    expect(logSystemError).not.toHaveBeenCalled();
    await eraseAt(45);
    expect(logSystemError).toHaveBeenCalledWith(
      "billing",
      expect.stringContaining("extra usage not charged yet"),
      expect.any(Error),
      { organization_id: ORG }
    );
    logSystemError.mockClear();
    await setPeriod("active", "2027-12-01");
    expect((await eraseAt(45))[0]).toMatchObject({
      reason: "paid period not over yet",
    });
    expect(logSystemError).not.toHaveBeenCalled();
  });

  it("goes on with the others when one fails", async () => {
    await sql`UPDATE organization SET deleted_at = ${new Date(DELETED_AT.getTime() + DAY)}, deactivated_at = now() WHERE id = ${OTHER}`;
    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION test_erase_throw() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END; $$;
      CREATE TRIGGER test_erase_throw BEFORE DELETE ON tags FOR EACH ROW WHEN (OLD.organization_id = '${ORG}') EXECUTE FUNCTION test_erase_throw();`);
    try {
      expect(await eraseAt(40)).toEqual([
        { organizationId: ORG, result: "failed" },
        { organizationId: OTHER, result: "erased" },
      ]);
    } finally {
      await sql.unsafe(
        "DROP TRIGGER test_erase_throw ON tags; DROP FUNCTION test_erase_throw();"
      );
    }
  });

  it("erases more than one batch, and a run in somebody else's workflow", async () => {
    await sql.begin(async (tx) => {
      // The database refuses new runs of a closed organization.
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`INSERT INTO workflow_executions (id, workflow_id, organization_id, user_id, status)
        SELECT ${`${ORG}-more-`} || n, ${`${ORG}-flow`}, ${ORG}, ${USER}, 'success' FROM generate_series(1, 450) AS n`;
      await tx`INSERT INTO workflow_executions (id, workflow_id, organization_id, user_id, status) VALUES (${`${ORG}-strange`}, ${`${OTHER}-flow`}, ${ORG}, ${USER}, 'success')`;
    });
    await fillTable(sql, "workflow_execution_logs", {
      id: `${ORG}-strange-log`,
      execution_id: `${ORG}-strange`,
    });
    expect((await eraseAt(35))[0]).toEqual({
      organizationId: ORG,
      result: "erased",
    });
    const runs =
      await sql`SELECT id FROM workflow_executions WHERE organization_id = ${ORG} ORDER BY id`;
    expect(runs.map(({ id }) => id)).toEqual([
      `${ORG}-paid-run`,
      `${ORG}-sold-run`,
    ]);
  });

  it("finds a wallet written with capital letters", async () => {
    await sql`UPDATE organization_wallets SET wallet_address = upper(wallet_address) WHERE organization_id = ${ORG}`;
    await eraseAt(35);
    expect(await rows(ORG)).toMatchObject(
      Object.fromEntries(ERASED_BY_WALLET.map((table) => [table, 0]))
    );
  });

  it("says when something is left, and finishes the next day", async () => {
    // A trigger that quietly keeps a row stands for any reason to be left.
    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION test_erase_keep() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$;
      CREATE TRIGGER test_erase_keep BEFORE DELETE ON address_book_entry FOR EACH ROW WHEN (OLD.organization_id = '${ORG}') EXECUTE FUNCTION test_erase_keep();`);
    try {
      expect(await eraseAt(35)).toEqual([
        {
          organizationId: ORG,
          result: "failed",
          left: { address_book_entry: 1 },
        },
      ]);
      expect(logSystemError).toHaveBeenCalledTimes(1);
      const [org] =
        await sql`SELECT erased_at FROM organization WHERE id = ${ORG}`;
      expect(org.erased_at).toBeNull();
    } finally {
      await sql.unsafe(
        "DROP TRIGGER test_erase_keep ON address_book_entry; DROP FUNCTION test_erase_keep();"
      );
    }
    expect((await eraseAt(36))[0].result).toBe("erased");
  });

  it("refuses a restore after the time is over", async () => {
    await sql`UPDATE organization SET deleted_at = now() - interval '30 days' WHERE id = ${ORG}`;
    const response = await restore(
      new Request("http://localhost", {
        method: "POST",
        headers: { Authorization: `Bearer ${SECRET}` },
      }),
      { params: Promise.resolve({ orgId: ORG }) }
    );
    expect([response.status, (await response.json()).code]).toEqual([
      409,
      "too_late",
    ]);
  });
});
