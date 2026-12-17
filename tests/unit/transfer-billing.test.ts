import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  isBillingEnabled,
  getOrgSubscription,
  getBillingDetails,
  updateCustomerEmail,
  logSystemError,
  people,
} = vi.hoisted(() => ({
  isBillingEnabled: vi.fn(),
  getOrgSubscription: vi.fn(),
  getBillingDetails: vi.fn(),
  updateCustomerEmail: vi.fn(),
  logSystemError: vi.fn(),
  people: { rows: [] as Record<string, unknown>[] },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/billing/feature-flag", () => ({ isBillingEnabled }));
vi.mock("@/lib/billing/subscription-read", () => ({ getOrgSubscription }));
vi.mock("@/lib/billing/providers", () => ({
  getBillingProvider: () => ({ getBillingDetails, updateCustomerEmail }),
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { EXTERNAL_SERVICE: "external_service" },
  logSystemError,
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => Promise.resolve(people.rows) }),
    }),
  },
}));

import {
  applyBillingEmailMove,
  planBillingEmailMove,
  revertBillingEmailMove,
} from "@/lib/org/transfer-billing";

const ORG = "org_1";
const PARAMS = {
  organizationId: ORG,
  previousOwnerUserId: "u_owner",
  newOwnerUserId: "u_admin",
};
const OWNER = {
  id: "u_owner",
  email: "alex@example.com",
  emailVerified: true,
  stepUpEmail: null,
  name: "Alex Rivera",
};
const ADMIN = {
  id: "u_admin",
  email: "sam@example.com",
  emailVerified: true,
  stepUpEmail: null,
  name: "Sam Lee",
};

beforeEach(() => {
  vi.clearAllMocks();
  isBillingEnabled.mockReturnValue(true);
  updateCustomerEmail.mockResolvedValue(undefined);
  getOrgSubscription.mockResolvedValue({ providerCustomerId: "cus_1" });
  getBillingDetails.mockResolvedValue({
    paymentMethod: null,
    billingEmail: "alex@example.com",
  });
  people.rows = [OWNER, ADMIN];
});

describe("planBillingEmailMove", () => {
  it("moves an email still on the previous owner's address", async () => {
    expect(await planBillingEmailMove(PARAMS)).toEqual({
      organizationId: ORG,
      customerId: "cus_1",
      from: "alex@example.com",
      to: "sam@example.com",
    });
  });

  it("matches the previous owner's address in any case", async () => {
    getBillingDetails.mockResolvedValue({ billingEmail: "Alex@Example.com" });

    expect((await planBillingEmailMove(PARAMS))?.from).toBe("Alex@Example.com");
  });

  it("matches a wallet owner's step-up email", async () => {
    people.rows = [
      { ...OWNER, email: "0xabc@wallet.keeperhub.com", stepUpEmail: "a@x.io" },
      ADMIN,
    ];
    getBillingDetails.mockResolvedValue({ billingEmail: "a@x.io" });

    expect((await planBillingEmailMove(PARAMS))?.to).toBe("sam@example.com");
  });

  it("keeps an email set on purpose", async () => {
    getBillingDetails.mockResolvedValue({ billingEmail: "finance@acme.io" });

    expect(await planBillingEmailMove(PARAMS)).toBeNull();
  });

  it("keeps the email when it already is the new owner's", async () => {
    people.rows = [
      { ...OWNER, email: "team@acme.io" },
      { ...ADMIN, email: "team@acme.io" },
    ];
    getBillingDetails.mockResolvedValue({ billingEmail: "team@acme.io" });

    expect(await planBillingEmailMove(PARAMS)).toBeNull();
  });

  it("keeps the email when the new owner has no address to send to", async () => {
    people.rows = [OWNER, { ...ADMIN, emailVerified: false }];

    expect(await planBillingEmailMove(PARAMS)).toBeNull();
    expect(getBillingDetails).not.toHaveBeenCalled();
  });

  it("does nothing without a billing customer", async () => {
    getOrgSubscription.mockResolvedValue({ providerCustomerId: null });

    expect(await planBillingEmailMove(PARAMS)).toBeNull();
    expect(getBillingDetails).not.toHaveBeenCalled();
  });

  it("does nothing when billing is off", async () => {
    isBillingEnabled.mockReturnValue(false);

    expect(await planBillingEmailMove(PARAMS)).toBeNull();
    expect(getOrgSubscription).not.toHaveBeenCalled();
  });

  it("throws when the provider cannot be read", async () => {
    getBillingDetails.mockRejectedValue(new Error("stripe down"));

    await expect(planBillingEmailMove(PARAMS)).rejects.toThrow("stripe down");
  });
});

describe("apply and revert", () => {
  const MOVE = {
    organizationId: ORG,
    customerId: "cus_1",
    from: "alex@example.com",
    to: "sam@example.com",
  };

  it("applies the new owner's email", async () => {
    await applyBillingEmailMove(MOVE);

    expect(updateCustomerEmail).toHaveBeenCalledWith(
      "cus_1",
      "sam@example.com"
    );
  });

  it("lets an apply failure through so the transaction rolls back", async () => {
    updateCustomerEmail.mockRejectedValue(new Error("stripe timeout"));

    await expect(applyBillingEmailMove(MOVE)).rejects.toThrow("stripe timeout");
  });

  it("reverts to the previous owner's email", async () => {
    await revertBillingEmailMove(MOVE);

    expect(updateCustomerEmail).toHaveBeenCalledWith(
      "cus_1",
      "alex@example.com"
    );
    expect(logSystemError).not.toHaveBeenCalled();
  });

  it("logs a failed revert instead of hiding the original error", async () => {
    updateCustomerEmail.mockRejectedValue(new Error("stripe down"));

    await expect(revertBillingEmailMove(MOVE)).resolves.toBeUndefined();
    expect(logSystemError).toHaveBeenCalledWith(
      "external_service",
      "[Transfer ownership] Billing email rollback failed",
      expect.any(Error),
      { organization_id: ORG }
    );
  });
});
