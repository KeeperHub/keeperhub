import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockFetchOrCreate = vi.fn();
const mockGetApiClient = vi.fn();

vi.mock("@/lib/turnkey/turnkey-operations", () => ({
  fetchOrCreateSolanaWalletAddress: (...args: unknown[]) =>
    mockFetchOrCreate(...args),
  getTurnkeyApiClient: () => mockGetApiClient(),
}));

const mockSetWalletSolanaAddress = vi.fn();
vi.mock("@/lib/org-wallets/repository", () => ({
  setWalletSolanaAddress: (...args: unknown[]) =>
    mockSetWalletSolanaAddress(...args),
}));

import type { OrganizationWallet } from "@/lib/db/schema";
import { ensureOrganizationSolanaAddress } from "@/lib/turnkey/ensure-solana-address";

const baseWallet: OrganizationWallet = {
  id: "wallet_1",
  organizationId: "org_1",
  userId: "user_1",
  createdByUserId: "user_1",
  email: "test@example.com",
  emailNormalized: "test@example.com",
  label: "Primary",
  isPrimary: true,
  walletAddress: "0xabc",
  solanaAddress: null,
  turnkeySubOrgId: "sub_org_1",
  turnkeyWalletId: "wallet_turnkey_1",
  turnkeyPrivateKeyId: "",
  isActive: true,
  createdAt: new Date(),
};

describe("ensureOrganizationSolanaAddress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SOLANA_WALLET_PROVISIONING_ENABLED = "true";
    mockGetApiClient.mockReturnValue({ mocked: true });
    mockSetWalletSolanaAddress.mockResolvedValue(undefined);
  });

  it("returns an existing address without calling Turnkey", async () => {
    const wallet = {
      ...baseWallet,
      solanaAddress: "ExistingSolAddress1111111111111111111111111",
    };

    const result = await ensureOrganizationSolanaAddress(wallet);

    expect(result).toBe("ExistingSolAddress1111111111111111111111111");
    expect(mockFetchOrCreate).not.toHaveBeenCalled();
    expect(mockSetWalletSolanaAddress).not.toHaveBeenCalled();
  });

  it("creates, persists, and returns a Solana address when missing", async () => {
    mockFetchOrCreate.mockResolvedValue(
      "NewSolAddress1111111111111111111111111111"
    );

    const result = await ensureOrganizationSolanaAddress(baseWallet);

    expect(result).toBe("NewSolAddress1111111111111111111111111111");
    expect(mockFetchOrCreate).toHaveBeenCalledWith(
      { mocked: true },
      "sub_org_1",
      "wallet_turnkey_1"
    );
    expect(mockSetWalletSolanaAddress).toHaveBeenCalledExactlyOnceWith(
      "wallet_1",
      "NewSolAddress1111111111111111111111111111"
    );
  });

  it("throws when provisioning is disabled", async () => {
    delete process.env.SOLANA_WALLET_PROVISIONING_ENABLED;

    await expect(ensureOrganizationSolanaAddress(baseWallet)).rejects.toThrow(
      /SOLANA_WALLET_PROVISIONING_ENABLED/
    );
    expect(mockFetchOrCreate).not.toHaveBeenCalled();
  });

  it("throws when Turnkey IDs are missing", async () => {
    await expect(
      ensureOrganizationSolanaAddress({
        ...baseWallet,
        turnkeySubOrgId: null,
      })
    ).rejects.toThrow(/missing sub-organization or wallet ID/);
  });
});
