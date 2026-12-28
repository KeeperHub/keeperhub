import "dotenv/config";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertTestDatabase } from "../utils/assert-test-database";

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");
const { provider } = vi.hoisted(() => ({
  provider: {
    createDraftInvoice: vi.fn(),
    cancelSubscriptionNow: vi.fn(),
    createInvoiceItem: vi.fn(),
    getSubscriptionDetails: vi.fn(),
    deleteDraftInvoice: vi.fn(),
    finalizeAndCollectInvoice: vi.fn(),
  },
}));
vi.mock("@/lib/billing/providers", () => ({
  getBillingProvider: () => provider,
}));

import { handleBillingEvent } from "@/lib/billing/handle-billing-event";
import type {
  BillingProvider,
  BillingWebhookEvent,
} from "@/lib/billing/provider";
import { findOpenBill } from "@/lib/org/last-bill";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const ORG = "test-last-usage-org";
const USER = "test-last-usage-user";
const DELETED_AT = new Date("2027-01-10T12:00:00Z");

describe("the plan of a deleted organization", () => {
  let sql: ReturnType<typeof postgres>;

  async function cleanup(): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`DELETE FROM security_audit_log WHERE organization_id = ${ORG}`;
    });
    await sql`DELETE FROM workflow_executions WHERE organization_id = ${ORG}`;
    await sql`DELETE FROM workflows WHERE organization_id = ${ORG}`;
    await sql`DELETE FROM execution_usage_periods WHERE organization_id = ${ORG}`;
    await sql`DELETE FROM overage_billing_records WHERE organization_id = ${ORG}`;
    await sql`DELETE FROM organization WHERE id = ${ORG}`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "true");
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
    await cleanup();
    await sql`INSERT INTO users (id, name, email, created_at, updated_at) VALUES (${USER}, 'Ada', 'ada@last-usage.test', now(), now())`;
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG}, 'Acme', ${ORG}, now())`;
    await sql`INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges) VALUES (${ORG}, 'F', ${USER}, ${ORG}, '[]', '[]')`;
    await sql`INSERT INTO workflow_executions (id, workflow_id, organization_id, user_id, status, started_at)
      SELECT ${ORG} || n, ${ORG}, ${ORG}, ${USER}, 'success', '2027-01-08' FROM generate_series(1, 1500) AS n`;
    await sql`INSERT INTO organization_subscriptions (id, organization_id, plan, tier, status, provider_subscription_id, provider_customer_id, current_period_start, current_period_end, cancel_at_period_end, plan_overrides)
      VALUES (${ORG}, ${ORG}, 'pro', '25k', 'active', 'sub_last', 'cus_1', '2027-01-05', '2027-02-05', true, ${sql.json({ maxExecutionsPerMonth: 500 })})`;
    await sql`UPDATE organization SET deleted_at = ${DELETED_AT}, deactivated_at = ${DELETED_AT} WHERE id = ${ORG}`;
  }, 30_000);

  afterAll(async () => {
    await cleanup();
    await sql.end();
    vi.unstubAllEnvs();
  });

  it("has its last usage charged once, also when the provider was down at first", async () => {
    const ended = () =>
      handleBillingEvent(
        {
          type: "subscription.deleted",
          data: { providerSubscriptionId: "sub_last" },
        } as BillingWebhookEvent,
        provider as unknown as BillingProvider
      );
    const open = () =>
      findOpenBill(ORG, DELETED_AT, new Date("2027-02-15T00:00:00Z"));

    provider.createDraftInvoice.mockRejectedValueOnce(new Error("down"));
    await expect(ended()).rejects.toThrow("down");
    expect(await open()).toBe("subscription still open");

    provider.createDraftInvoice.mockResolvedValue({ invoiceId: "in_1" });
    provider.createInvoiceItem.mockResolvedValue({ invoiceItemId: "ii_1" });
    provider.finalizeAndCollectInvoice.mockResolvedValue({ paid: true });
    await ended();
    await ended();
    expect(provider.createInvoiceItem).toHaveBeenCalledTimes(1);
    const charges =
      await sql`SELECT overage_count, status FROM overage_billing_records WHERE organization_id = ${ORG}`;
    expect([...charges]).toEqual([{ overage_count: 1000, status: "billed" }]);

    // Until the paid invoice is on record.
    expect(await open()).toBe("extra usage not charged yet");
    await sql`UPDATE overage_billing_records SET provider_invoice_id = 'in_1' WHERE organization_id = ${ORG}`;
    expect(await open()).toBeNull();
  });

  it("is ended when it is bought while the delete finishes", async () => {
    await sql`UPDATE organization SET deleted_at = NULL WHERE id = ${ORG}`;
    provider.getSubscriptionDetails.mockResolvedValue({
      priceId: process.env.STRIPE_PRICE_PRO_25K_MONTHLY,
      status: "active",
      cancelAtPeriodEnd: false,
      periodStart: DELETED_AT,
      periodEnd: new Date("2027-02-10T12:00:00Z"),
    });
    const other = postgres(DATABASE_URL, { max: 1 });
    try {
      const locked = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      const deleting = other.begin(async (tx) => {
        await tx`UPDATE organization SET deleted_at = ${DELETED_AT} WHERE id = ${ORG}`;
        locked.resolve();
        await go.promise;
      });
      await locked.promise;
      const buying = handleBillingEvent(
        {
          type: "checkout.completed",
          data: { organizationId: ORG, providerSubscriptionId: "sub_new" },
        } as BillingWebhookEvent,
        provider as unknown as BillingProvider
      );
      try {
        await vi.waitFor(async () => {
          const waiting =
            await sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          expect(waiting.length).toBeGreaterThan(0);
        }, 3000);
      } finally {
        go.resolve();
        await Promise.all([deleting, buying]);
      }
    } finally {
      await other.end();
    }
    expect(provider.cancelSubscriptionNow).toHaveBeenCalledWith("sub_new");
    const [plan] =
      await sql`SELECT provider_subscription_id FROM organization_subscriptions WHERE organization_id = ${ORG}`;
    expect(plan.provider_subscription_id).not.toBe("sub_new");
  });
});
