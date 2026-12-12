import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockFindPrimaryWallet = vi.fn();
const mockHasPrimaryWallet = vi.fn();
vi.mock("@/lib/org-wallets/repository", () => ({
  findPrimaryWallet: (...args: unknown[]) => mockFindPrimaryWallet(...args),
  hasPrimaryWallet: (...args: unknown[]) => mockHasPrimaryWallet(...args),
}));

import {
  getOrganizationWallet,
  organizationHasWallet,
} from "@/lib/web3/wallet-helpers";

const ORG_ID = "org_signing";

// The signer and the execute wallet check must read the caller's own org.
describe("wallet-helpers org lookups", () => {
  beforeEach(() => {
    mockFindPrimaryWallet.mockReset();
    mockHasPrimaryWallet.mockReset();
  });

  it("returns the org's primary wallet", async () => {
    const wallet = { id: "w1", organizationId: ORG_ID };
    mockFindPrimaryWallet.mockResolvedValue(wallet);

    await expect(getOrganizationWallet(ORG_ID)).resolves.toBe(wallet);
    expect(mockFindPrimaryWallet).toHaveBeenCalledWith(ORG_ID);
  });

  it("throws when the org has no primary wallet", async () => {
    mockFindPrimaryWallet.mockResolvedValue(null);

    await expect(getOrganizationWallet(ORG_ID)).rejects.toThrow(
      "No wallet found for organization"
    );
  });

  it("asks whether the org itself has a primary wallet", async () => {
    mockHasPrimaryWallet.mockResolvedValue(true);

    await expect(organizationHasWallet(ORG_ID)).resolves.toBe(true);
    expect(mockHasPrimaryWallet).toHaveBeenCalledWith(ORG_ID);
  });
});
