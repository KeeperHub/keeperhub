import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/billing/feature-flag", () => ({ isBillingEnabled: () => true }));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  resolveOrganizationId: async () => ({ organizationId: "org_1" }),
}));
vi.mock("@/lib/web3/chain-adapter/explorer", () => ({
  buildChainTransactionUrl: async (_chainId: number, hash: string) =>
    `https://explorer.test/tx/${hash}`,
}));
const listPaygPaymentsPage = vi.fn();
vi.mock("@/lib/billing/payg/payments", () => ({
  listPaygPaymentsPage: (...a: unknown[]) => listPaygPaymentsPage(...a),
}));

import { GET } from "@/app/api/billing/payg/charges/route";

function row(
  executionId: string,
  status: string,
  txHash: string | null,
  creditedFromId: string | null
) {
  return {
    executionId,
    amountRaw: "10000",
    txHash,
    status,
    creditedFromId,
    chainId: 8453,
    createdAt: new Date("2026-11-29T00:00:00Z"),
    workflowId: null,
    workflowName: null,
  };
}

beforeEach(() => {
  listPaygPaymentsPage.mockReset();
});

describe("GET /api/billing/payg/charges", () => {
  it("gives each charge its state: paid, paid by credit, owed back as credit, or credit used", async () => {
    listPaygPaymentsPage.mockResolvedValue({
      items: [
        row("paid", "settled", "0xaa", null),
        row("by-credit", "settled", null, "owed_1"),
        row("owed", "refund_due", "0xbb", null),
        row("owed-by-credit", "refund_due", null, "owed_2"),
        row("used", "credited", "0xcc", null),
      ],
      total: 5,
    });

    const response = await GET(
      new Request("https://app.test/api/billing/payg/charges")
    );
    const body = (await response.json()) as {
      items: {
        executionId: string;
        state: string;
        txUrl: string | null;
        paidByCredit: boolean;
      }[];
    };

    expect(
      body.items.map((item) => [
        item.executionId,
        item.state,
        item.txUrl,
        item.paidByCredit,
      ])
    ).toEqual([
      ["paid", "paid", "https://explorer.test/tx/0xaa", false],
      ["by-credit", "paid_by_credit", null, true],
      ["owed", "credit_due", "https://explorer.test/tx/0xbb", false],
      // Paid by credit, then owed back itself: it keeps saying it was paid by credit.
      ["owed-by-credit", "credit_due", null, true],
      ["used", "credit_used", "https://explorer.test/tx/0xcc", false],
    ]);
  });
});
