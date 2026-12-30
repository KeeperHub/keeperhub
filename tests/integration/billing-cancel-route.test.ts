import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/security/org-role", () => ({
  isOrgActive: vi.fn().mockResolvedValue(true),
}));

vi.mock("server-only", () => ({}));

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

const mockGetSession = vi.fn();
const mockGetActiveMember = vi.fn();

vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      getActiveMember: (...args: unknown[]) => mockGetActiveMember(...args),
    },
  },
}));

const mockSelectLimit = vi.fn().mockResolvedValue([]);
const mockUpdateWhere = vi.fn();
const mockUpdateSet = vi.fn().mockReturnValue({ where: mockUpdateWhere });

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: mockSelectLimit,
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: mockUpdateSet,
    })),
  },
}));

vi.mock("@/lib/db/schema", () => ({
  organizationSubscriptions: {
    organizationId: "organizationId",
    providerSubscriptionId: "providerSubscriptionId",
  },
}));

const mockCancelSubscription = vi.fn();
const mockCancelNow = vi.fn();
const mockHasPaidInvoice = vi.fn();

vi.mock("@/lib/billing/providers", () => ({
  getBillingProvider: () => ({
    cancelSubscription: mockCancelSubscription,
    cancelSubscriptionNow: mockCancelNow,
    hasPaidInvoice: mockHasPaidInvoice,
  }),
}));

import { POST } from "@/app/api/billing/cancel/route";

function mockSession(): void {
  mockGetSession.mockResolvedValue({
    user: { id: "usr_1", email: "user@test.com" },
    session: { activeOrganizationId: "org_1" },
  });
  mockGetActiveMember.mockResolvedValue({ role: "owner" });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_BILLING_ENABLED = "true";
});

describe("POST /api/billing/cancel", () => {
  it("cancels subscription", async () => {
    mockSession();
    const periodEnd = new Date("2025-02-01");
    mockSelectLimit.mockResolvedValue([
      {
        plan: "pro",
        providerSubscriptionId: "sub_1",
        status: "active",
      },
    ]);
    mockCancelSubscription.mockResolvedValue({
      cancelAtPeriodEnd: true,
      periodEnd,
    });

    const response = await POST(
      new Request("http://localhost/api/billing/cancel", { method: "POST" })
    );
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.canceled).toBe(true);
    expect(json.periodEnd).toBe(periodEnd.toISOString());
    expect(mockCancelSubscription).toHaveBeenCalledWith("sub_1");
    // Only the row of this subscription, not of one bought meanwhile.
    expect(mockUpdateWhere).toHaveBeenCalledWith(
      and(
        eq("organizationId" as never, "org_1"),
        eq("providerSubscriptionId" as never, "sub_1")
      )
    );
  });

  it("ends a subscription nobody paid for at once, though it shows Free", async () => {
    mockSession();
    mockSelectLimit.mockResolvedValue([
      { plan: "free", providerSubscriptionId: "sub_1", status: "past_due" },
    ]);
    mockHasPaidInvoice.mockResolvedValue(false);

    const response = await POST(
      new Request("http://localhost/api/billing/cancel", { method: "POST" })
    );

    expect(await response.json()).toEqual({ canceled: true, periodEnd: null });
    expect(mockCancelNow).toHaveBeenCalledWith("sub_1");
    expect(mockCancelSubscription).not.toHaveBeenCalled();
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ status: "canceled", cancelAtPeriodEnd: false })
    );
  });

  it("keeps the paid time when it was paid after all", async () => {
    mockSession();
    mockSelectLimit.mockResolvedValue([
      { plan: "free", providerSubscriptionId: "sub_1", status: "past_due" },
    ]);
    mockHasPaidInvoice.mockResolvedValue(true);
    mockCancelSubscription.mockResolvedValue({ periodEnd: null });

    await POST(
      new Request("http://localhost/api/billing/cancel", { method: "POST" })
    );

    expect(mockCancelNow).not.toHaveBeenCalled();
    expect(mockCancelSubscription).toHaveBeenCalledWith("sub_1");
  });

  it("has nothing to cancel once the subscription ended", async () => {
    mockSession();
    mockSelectLimit.mockResolvedValue([
      { plan: "free", providerSubscriptionId: "sub_1", status: "canceled" },
    ]);

    const response = await POST(
      new Request("http://localhost/api/billing/cancel", { method: "POST" })
    );

    expect(response.status).toBe(400);
  });

  it("returns 401 without auth", async () => {
    mockGetSession.mockResolvedValue(null);

    const response = await POST(
      new Request("http://localhost/api/billing/cancel", { method: "POST" })
    );

    expect(response.status).toBe(401);
  });

  it("returns 403 for non-owner", async () => {
    mockGetSession.mockResolvedValue({
      user: { id: "usr_1", email: "user@test.com" },
      session: { activeOrganizationId: "org_1" },
    });
    mockGetActiveMember.mockResolvedValue({ role: "member" });

    const response = await POST(
      new Request("http://localhost/api/billing/cancel", { method: "POST" })
    );

    expect(response.status).toBe(403);
  });

  it("returns 400 with no active subscription", async () => {
    mockSession();
    mockSelectLimit.mockResolvedValue([
      { plan: "free", providerSubscriptionId: null },
    ]);

    const response = await POST(
      new Request("http://localhost/api/billing/cancel", { method: "POST" })
    );

    expect(response.status).toBe(400);
  });

  it("returns 404 when billing is disabled", async () => {
    process.env.NEXT_PUBLIC_BILLING_ENABLED = "false";

    const response = await POST(
      new Request("http://localhost/api/billing/cancel", { method: "POST" })
    );

    expect(response.status).toBe(404);
  });
});
