import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockCreateTurnkeyWallet = vi.fn();
vi.mock("@/lib/turnkey/turnkey-client", () => ({
  createTurnkeyWallet: (...args: unknown[]) => mockCreateTurnkeyWallet(...args),
}));

// The one-primary-index check behind insertPrimaryWallet is covered by
// tests/db/org-wallets-repository.db.test.ts.
const mockFindPrimaryWallet = vi.fn();
const mockInsertPrimaryWallet = vi.fn();
vi.mock("@/lib/org-wallets/repository", () => ({
  findPrimaryWallet: (...args: unknown[]) => mockFindPrimaryWallet(...args),
  insertPrimaryWallet: (...args: unknown[]) => mockInsertPrimaryWallet(...args),
}));

vi.mock("@/lib/address-utils", () => ({
  normalizeAddressForStorage: (address: string) => address,
}));

const mockCreateIntegration = vi.fn();
vi.mock("@/lib/db/integrations", () => ({
  createIntegration: (...args: unknown[]) => mockCreateIntegration(...args),
  buildWalletIntegrationPayload: (
    userId: string,
    organizationId: string,
    walletAddress: string
  ) => ({ userId, organizationId, walletAddress }),
}));

const mockRecordWalletInAddressBook = vi.fn();
vi.mock("@/lib/address-book/record-wallet", () => ({
  recordWalletInAddressBook: (...args: unknown[]) =>
    mockRecordWalletInAddressBook(...args),
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { EXTERNAL_SERVICE: "EXTERNAL_SERVICE" },
  logSystemWarn: vi.fn(),
}));

import {
  PrimaryWalletRaceError,
  provisionOrganizationWallet,
} from "@/lib/turnkey/provision-org-wallet";

const INPUT = {
  userId: "user-1",
  organizationId: "org-12345678",
  email: "user@example.com",
};

const TURNKEY_RESULT = {
  subOrgId: "tk-sub-org",
  walletId: "tk-wallet",
  privateKeyId: "",
  walletAddress: "0x00000000000000000000000000000000000000aa",
  solanaAddress: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
};

function existingRow(): Record<string, unknown> {
  return {
    id: "wallet-existing",
    walletAddress: "0x00000000000000000000000000000000000000bb",
    solanaAddress: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    turnkeyWalletId: "tk-wallet-existing",
    turnkeySubOrgId: "tk-sub-org-existing",
    isActive: true,
  };
}

describe("provisionOrganizationWallet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindPrimaryWallet.mockReset();
    mockInsertPrimaryWallet.mockReset();
  });

  it("is a no-op when the org already has its primary wallet", async () => {
    mockFindPrimaryWallet.mockResolvedValueOnce(existingRow());

    const result = await provisionOrganizationWallet(INPUT);

    expect(result.created).toBe(false);
    expect(result.walletAddress).toBe(existingRow().walletAddress);
    expect(mockFindPrimaryWallet).toHaveBeenCalledWith(INPUT.organizationId);
    expect(mockCreateTurnkeyWallet).not.toHaveBeenCalled();
    expect(mockInsertPrimaryWallet).not.toHaveBeenCalled();
  });

  it("creates the wallet, integration, and address-book entry on the happy path", async () => {
    mockFindPrimaryWallet.mockResolvedValueOnce(null);
    mockCreateTurnkeyWallet.mockResolvedValueOnce(TURNKEY_RESULT);
    mockInsertPrimaryWallet.mockResolvedValueOnce({ inserted: true });

    const result = await provisionOrganizationWallet(INPUT);

    expect(result).toEqual({
      created: true,
      walletAddress: TURNKEY_RESULT.walletAddress,
      solanaAddress: TURNKEY_RESULT.solanaAddress,
      walletId: TURNKEY_RESULT.walletId,
      subOrgId: TURNKEY_RESULT.subOrgId,
    });
    expect(mockCreateTurnkeyWallet).toHaveBeenCalledWith(
      INPUT.email,
      `org-${INPUT.organizationId.slice(0, 8)}`
    );
    expect(mockInsertPrimaryWallet).toHaveBeenCalledWith({
      createdByUserId: INPUT.userId,
      organizationId: INPUT.organizationId,
      email: INPUT.email,
      walletAddress: TURNKEY_RESULT.walletAddress,
      solanaAddress: TURNKEY_RESULT.solanaAddress,
      turnkeySubOrgId: TURNKEY_RESULT.subOrgId,
      turnkeyWalletId: TURNKEY_RESULT.walletId,
      turnkeyPrivateKeyId: TURNKEY_RESULT.privateKeyId,
    });
    expect(mockCreateIntegration).toHaveBeenCalledTimes(1);
    expect(mockRecordWalletInAddressBook).toHaveBeenCalledTimes(1);
  });

  it("returns the winner when a concurrent provision inserted first", async () => {
    mockFindPrimaryWallet
      .mockResolvedValueOnce(null) // initial check: no wallet
      .mockResolvedValueOnce(existingRow()); // re-read after the race
    mockCreateTurnkeyWallet.mockResolvedValueOnce(TURNKEY_RESULT);
    mockInsertPrimaryWallet.mockResolvedValueOnce({ inserted: false });

    const result = await provisionOrganizationWallet(INPUT);

    expect(result.created).toBe(false);
    expect(result.walletAddress).toBe(existingRow().walletAddress);
    expect(mockFindPrimaryWallet).toHaveBeenNthCalledWith(
      2,
      INPUT.organizationId
    );
    // We lost the race, so we must not write the integration/address book.
    expect(mockCreateIntegration).not.toHaveBeenCalled();
    expect(mockRecordWalletInAddressBook).not.toHaveBeenCalled();
  });

  it("throws when the race winner cannot be read back", async () => {
    mockFindPrimaryWallet.mockResolvedValue(null);
    mockCreateTurnkeyWallet.mockResolvedValueOnce(TURNKEY_RESULT);
    mockInsertPrimaryWallet.mockResolvedValueOnce({ inserted: false });

    await expect(provisionOrganizationWallet(INPUT)).rejects.toBeInstanceOf(
      PrimaryWalletRaceError
    );
    expect(mockCreateIntegration).not.toHaveBeenCalled();
  });

  it("rethrows any other insert error", async () => {
    mockFindPrimaryWallet.mockResolvedValueOnce(null);
    mockCreateTurnkeyWallet.mockResolvedValueOnce(TURNKEY_RESULT);
    mockInsertPrimaryWallet.mockRejectedValueOnce(
      new Error("connection reset")
    );

    await expect(provisionOrganizationWallet(INPUT)).rejects.toThrow(
      "connection reset"
    );
  });
});
