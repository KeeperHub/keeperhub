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
const provider = vi.hoisted(() => ({
  getSubscriptionDetails: vi.fn(),
  listOpenInvoices: vi.fn(),
  hasPaidInvoice: vi.fn(),
}));
vi.mock("@/lib/billing/providers", () => ({
  getBillingProvider: () => provider,
}));

import { readUnpaid } from "@/lib/org/read-unpaid";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test-unpaid-";
const ORG = `${PREFIX}org`;
const SUBSCRIPTION = `${PREFIX}sub`;
const END = new Date("2027-01-31T00:00:00Z");

describe("what an organization still has to end or pay", () => {
  let sql: ReturnType<typeof postgres>;

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
  });

  afterAll(async () => {
    await sql`DELETE FROM organization WHERE id = ${ORG}`;
    await sql.end();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "true");
    provider.listOpenInvoices.mockResolvedValue([]);
    provider.hasPaidInvoice.mockResolvedValue(true);
    await sql`DELETE FROM organization WHERE id = ${ORG}`;
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG}, 'Acme', ${ORG}, now())`;
  });

  async function subscribe(
    ours: { plan: string; status: string },
    theirs: { status: string; cancelAtPeriodEnd?: boolean }
  ): Promise<void> {
    await sql`DELETE FROM organization_subscriptions WHERE organization_id = ${ORG}`;
    await sql`INSERT INTO organization_subscriptions (id, organization_id, provider_customer_id, provider_subscription_id, plan, status) VALUES (${`${PREFIX}s`}, ${ORG}, ${`${PREFIX}cus`}, ${SUBSCRIPTION}, ${ours.plan}, ${ours.status})`;
    provider.getSubscriptionDetails.mockResolvedValue({
      cancelAtPeriodEnd: false,
      periodEnd: END,
      ...theirs,
    });
  }

  const owe = async (status: string, invoiceId: string | null) => {
    await sql`INSERT INTO overage_billing_records (id, organization_id, period_start, period_end, execution_limit, total_executions, overage_count, overage_rate_cents, total_charge_cents) VALUES (${`${PREFIX}o`}, ${ORG}, now(), now(), 1, 2, 1, 1, 1)`;
    await sql`INSERT INTO execution_debt (id, organization_id, overage_record_id, provider_invoice_id, debt_executions, status, enforced_at) VALUES (${`${PREFIX}d`}, ${ORG}, ${`${PREFIX}o`}, ${invoiceId}, 1, ${status}, now())`;
  };
  const invoice = (id: string, subscriptionId?: string, amountDue = 100) => ({
    id,
    amountDue,
    currency: "usd",
    url: "https://pay",
    subscriptionId,
  });

  it("finds nothing in an organization that never paid", async () => {
    expect(await readUnpaid(ORG)).toEqual({
      plan: "none",
      periodEnd: null,
      chargesUsageLater: false,
      invoices: [],
      debtForSupport: false,
      owedRaw: BigInt(0),
      unreadable: false,
    });
  });

  it.each([
    ["live", "pro", "active", "active", false],
    ["ending", "pro", "active", "active", true],
    ["unpaid", "free", "past_due", "past_due", false],
    ["none", "free", "canceled", "canceled", false],
    // Only one of the two says it ended.
    ["live", "pro", "active", "canceled", false],
    ["unpaid", "free", "canceled", "past_due", false],
  ])(
    "plan %s: %s, ours %s, theirs %s, ending %s",
    async (expected, plan, ours, theirs, ending) => {
      await subscribe(
        { plan, status: ours },
        { status: theirs, cancelAtPeriodEnd: ending }
      );
      const { plan: found, periodEnd } = await readUnpaid(ORG);
      expect(found).toBe(expected);
      expect(periodEnd).toEqual(expected === "none" ? null : END);
    }
  );

  it("says that extra usage is charged later, where the plan has it", async () => {
    await subscribe({ plan: "pro", status: "active" }, { status: "active" });
    expect((await readUnpaid(ORG)).chargesUsageLater).toBe(true);
    await subscribe({ plan: "free", status: "unpaid" }, { status: "unpaid" });
    expect((await readUnpaid(ORG)).chargesUsageLater).toBe(false);
  });

  it("lists open invoices, not those of a subscription nobody paid for", async () => {
    await subscribe({ plan: "pro", status: "active" }, { status: "active" });
    provider.listOpenInvoices.mockResolvedValue([
      invoice("paid-before", "sub_a"),
      invoice("never-paid", "sub_b"),
      invoice("extra-usage"),
      invoice("nothing-left", undefined, 0),
    ]);
    provider.hasPaidInvoice.mockImplementation(async (id) => id === "sub_a");
    const { invoices } = await readUnpaid(ORG);
    expect(invoices.map(({ id }) => id)).toEqual([
      "paid-before",
      "extra-usage",
    ]);
  });

  it.each([
    ["its invoice can be paid", "active", "inv_1", false],
    ["its invoice cannot be paid any more", "active", "inv_old", true],
    ["it has no invoice", "active", null, true],
    ["it was cleared", "cleared", null, false],
  ])(
    "sends a debt to support when %s",
    async (_, status, invoiceId, support) => {
      await subscribe(
        { plan: "free", status: "canceled" },
        { status: "canceled" }
      );
      provider.listOpenInvoices.mockResolvedValue([invoice("inv_1")]);
      await owe(status, invoiceId);
      expect((await readUnpaid(ORG)).debtForSupport).toBe(support);
    }
  );

  it("adds up what KeeperHub owes", async () => {
    for (const [id, amount, status] of [
      ["1", "1000", "refund_due"],
      ["2", "500", "refund_due"],
      ["3", "7", "settled"],
    ]) {
      await sql`INSERT INTO payg_payments (id, organization_id, execution_id, amount_raw, chain_id, payer_address, treasury_address, status) VALUES (${`${PREFIX}${id}`}, ${ORG}, ${id}, ${amount}, 8453, 'a', 'b', ${status})`;
    }
    expect((await readUnpaid(ORG)).owedRaw).toBe(BigInt(1500));
  });

  it("counts nothing of another organization", async () => {
    const other = `${PREFIX}other`;
    await subscribe(
      { plan: "free", status: "canceled" },
      { status: "canceled" }
    );
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${other}, 'Other', ${other}, now())`;
    try {
      await owe("active", null);
      await sql`INSERT INTO payg_payments (id, organization_id, execution_id, amount_raw, chain_id, payer_address, treasury_address, status) VALUES (${`${PREFIX}x`}, ${other}, 'x', '9', 8453, 'a', 'b', 'refund_due')`;
      await sql`UPDATE execution_debt SET organization_id = ${other} WHERE id = ${`${PREFIX}d`}`;
      expect(await readUnpaid(ORG)).toMatchObject({
        debtForSupport: false,
        owedRaw: BigInt(0),
      });
    } finally {
      await sql`DELETE FROM organization WHERE id = ${other}`;
    }
  });

  it.each([
    "getSubscriptionDetails",
    "listOpenInvoices",
    "hasPaidInvoice",
  ] as const)("says so when %s gets no answer", async (method) => {
    provider.listOpenInvoices.mockResolvedValue([invoice("i", "sub_a")]);
    await subscribe({ plan: "pro", status: "active" }, { status: "active" });
    provider[method].mockRejectedValue(new Error("offline"));
    expect((await readUnpaid(ORG)).unreadable).toBe(true);
  });

  it("asks nobody while billing is off", async () => {
    await subscribe({ plan: "pro", status: "active" }, { status: "active" });
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "false");
    expect((await readUnpaid(ORG)).plan).toBe("none");
    expect(provider.getSubscriptionDetails).not.toHaveBeenCalled();
  });
});
