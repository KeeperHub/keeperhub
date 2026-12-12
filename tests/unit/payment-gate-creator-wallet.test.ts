import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockFindPrimaryWalletAddress = vi.fn();
vi.mock("@/lib/org-wallets/repository", () => ({
  findPrimaryWalletAddress: (...args: unknown[]) =>
    mockFindPrimaryWalletAddress(...args),
}));

import { resolveCreatorWallet } from "@/lib/payments/x402/payment-gate";

const PAY_TO = "0x00000000000000000000000000000000000000aa";

describe("resolveCreatorWallet", () => {
  beforeEach(() => {
    mockFindPrimaryWalletAddress.mockReset();
  });

  it("pays the listing org's own primary wallet", async () => {
    mockFindPrimaryWalletAddress.mockResolvedValue(PAY_TO);

    await expect(resolveCreatorWallet("org_listing")).resolves.toBe(PAY_TO);
    expect(mockFindPrimaryWalletAddress).toHaveBeenCalledWith("org_listing");
  });

  it("returns null when the org has no primary wallet", async () => {
    mockFindPrimaryWalletAddress.mockResolvedValue(null);

    await expect(resolveCreatorWallet("org_listing")).resolves.toBeNull();
  });

  it("returns null without a lookup when the workflow has no org", async () => {
    await expect(resolveCreatorWallet(null)).resolves.toBeNull();
    expect(mockFindPrimaryWalletAddress).not.toHaveBeenCalled();
  });
});
