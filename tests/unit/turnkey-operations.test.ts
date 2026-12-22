import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createRequire } from "node:module";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  createOrFindEvmSubOrg,
  createTurnkeyWallet,
  fetchOrCreateSolanaWalletAddress,
  getTurnkeyRootUser,
  TurnkeyCreateUnansweredError,
  updateTurnkeyUserEmail,
} from "@/lib/turnkey/turnkey-operations";

const mockApiClientInstance = {
  createSubOrganization: vi.fn(),
  getWalletAccounts: vi.fn(),
  createWalletAccounts: vi.fn(),
  getSubOrgIds: vi.fn(),
  getWallets: vi.fn(),
  getWhoami: vi.fn(),
  getUser: vi.fn(),
  updateUserEmail: vi.fn(),
};

vi.mock("@turnkey/sdk-server", () => {
  class MockTurnkey {
    apiClient() {
      return mockApiClientInstance;
    }
  }
  return {
    Turnkey: MockTurnkey,
  };
});

// The class the SDK's API client throws: its own copy, not the exported one.
const sdkRequire = createRequire(require.resolve("@turnkey/sdk-server"));
const { TurnkeyRequestError: SdkThrownRequestError } = sdkRequire(
  "./__types__/base.js"
) as {
  TurnkeyRequestError: new (input: { code: number; message: string }) => Error;
};

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    EXTERNAL_SERVICE: "EXTERNAL_SERVICE",
  },
  logSystemError: vi.fn(),
}));

describe("turnkey-operations - createTurnkeyWallet", () => {
  let mockApiClient: typeof mockApiClientInstance;
  beforeEach(() => {
    vi.clearAllMocks();
    mockApiClientInstance.createSubOrganization.mockReset();
    mockApiClientInstance.getWalletAccounts.mockReset();
    mockApiClientInstance.createWalletAccounts.mockReset();
    mockApiClientInstance.getSubOrgIds.mockReset();
    mockApiClientInstance.getWallets.mockReset();

    process.env.TURNKEY_API_PUBLIC_KEY = "mock-public-key";
    process.env.TURNKEY_API_PRIVATE_KEY = "mock-private-key";
    process.env.TURNKEY_ORGANIZATION_ID = "mock-org-id";
    process.env.SOLANA_WALLET_PROVISIONING_ENABLED = "true";

    mockApiClient = mockApiClientInstance;
  });

  it("successfully extracts EVM and Solana addresses when multi-account succeeds", async () => {
    mockApiClient.createSubOrganization.mockResolvedValue({
      subOrganizationId: "mock-sub-org-id",
      wallet: {
        walletId: "mock-wallet-id",
        addresses: ["evm-address-1", "sol-address-1"],
      },
    });

    mockApiClient.getWalletAccounts.mockResolvedValue({
      accounts: [
        {
          address: "evm-address-1",
          addressFormat: "ADDRESS_FORMAT_ETHEREUM",
        },
        {
          address: "sol-address-1",
          addressFormat: "ADDRESS_FORMAT_SOLANA",
        },
      ],
    });

    const result = await createTurnkeyWallet("test@keeperhub.com", "test-org");

    expect(result).toEqual({
      subOrgId: "mock-sub-org-id",
      walletId: "mock-wallet-id",
      privateKeyId: "",
      walletAddress: "evm-address-1",
      solanaAddress: "sol-address-1",
    });

    expect(mockApiClient.createSubOrganization).toHaveBeenCalled();
    expect(mockApiClient.getWalletAccounts).toHaveBeenCalledWith({
      organizationId: "mock-sub-org-id",
      walletId: "mock-wallet-id",
    });
  });

  it("falls back to EVM-only creation when multi-account throws and no existing sub-org found", async () => {
    mockApiClient.createSubOrganization.mockRejectedValueOnce(
      new Error("Multi-account creation failed")
    );

    mockApiClient.getSubOrgIds.mockResolvedValue({ organizationIds: [] });

    mockApiClient.createSubOrganization.mockResolvedValueOnce({
      subOrganizationId: "mock-sub-org-id",
      wallet: {
        walletId: "mock-wallet-id",
        addresses: ["evm-address-1"],
      },
    });

    mockApiClient.getWalletAccounts
      .mockResolvedValueOnce({
        accounts: [
          {
            address: "evm-address-1",
            addressFormat: "ADDRESS_FORMAT_ETHEREUM",
          },
        ],
      })
      .mockResolvedValueOnce({
        accounts: [
          {
            address: "evm-address-1",
            addressFormat: "ADDRESS_FORMAT_ETHEREUM",
          },
          {
            address: "sol-address-fallback",
            addressFormat: "ADDRESS_FORMAT_SOLANA",
          },
        ],
      });

    mockApiClient.createWalletAccounts.mockResolvedValue({
      addresses: ["sol-address-fallback"],
    });

    const result = await createTurnkeyWallet("test@keeperhub.com", "test-org");

    expect(result).toEqual({
      subOrgId: "mock-sub-org-id",
      walletId: "mock-wallet-id",
      privateKeyId: "",
      walletAddress: "evm-address-1",
      solanaAddress: "sol-address-fallback",
    });

    expect(mockApiClient.createSubOrganization).toHaveBeenCalledTimes(2);
    expect(mockApiClient.createWalletAccounts).toHaveBeenCalledWith({
      organizationId: "mock-sub-org-id",
      walletId: "mock-wallet-id",
      accounts: [
        {
          curve: "CURVE_ED25519",
          pathFormat: "PATH_FORMAT_BIP32",
          path: "m/44'/501'/0'/0'",
          addressFormat: "ADDRESS_FORMAT_SOLANA",
        },
      ],
    });
    expect(logSystemError).toHaveBeenCalledWith(
      ErrorCategory.EXTERNAL_SERVICE,
      expect.stringContaining("Two-account sub-org creation failed"),
      expect.any(Error),
      expect.any(Object)
    );
  });

  it("reconciles existing sub-org by name when primary partially succeeded server-side (B5)", async () => {
    mockApiClient.createSubOrganization.mockRejectedValueOnce(
      new Error("Network timeout after sub-org created")
    );

    mockApiClient.getSubOrgIds.mockResolvedValue({
      organizationIds: ["existing-sub-org-id"],
    });
    mockApiClient.getWallets.mockResolvedValue({
      wallets: [{ walletId: "existing-wallet-id" }],
    });

    mockApiClient.getWalletAccounts
      .mockResolvedValueOnce({
        accounts: [
          {
            address: "evm-address-recovered",
            addressFormat: "ADDRESS_FORMAT_ETHEREUM",
          },
        ],
      })
      .mockResolvedValueOnce({
        accounts: [
          {
            address: "evm-address-recovered",
            addressFormat: "ADDRESS_FORMAT_ETHEREUM",
          },
          {
            address: "sol-address-recovered",
            addressFormat: "ADDRESS_FORMAT_SOLANA",
          },
        ],
      })
      .mockResolvedValueOnce({
        accounts: [
          {
            address: "evm-address-recovered",
            addressFormat: "ADDRESS_FORMAT_ETHEREUM",
          },
          {
            address: "sol-address-recovered",
            addressFormat: "ADDRESS_FORMAT_SOLANA",
          },
        ],
      });

    mockApiClient.createWalletAccounts.mockResolvedValue({
      addresses: ["sol-address-recovered"],
    });

    const result = await createTurnkeyWallet("test@keeperhub.com", "test-org");

    expect(result).toEqual({
      subOrgId: "existing-sub-org-id",
      walletId: "existing-wallet-id",
      privateKeyId: "",
      walletAddress: "evm-address-recovered",
      solanaAddress: "sol-address-recovered",
    });

    expect(mockApiClient.createSubOrganization).toHaveBeenCalledTimes(1);
    expect(logSystemError).toHaveBeenCalledWith(
      ErrorCategory.EXTERNAL_SERVICE,
      expect.stringContaining("Reconciled existing sub-org by name"),
      undefined,
      expect.any(Object)
    );
  });

  it("reuses an existing Solana account on reconcile without createWalletAccounts", async () => {
    mockApiClient.createSubOrganization.mockRejectedValueOnce(
      new Error("Network timeout after sub-org created")
    );

    mockApiClient.getSubOrgIds.mockResolvedValue({
      organizationIds: ["existing-sub-org-id"],
    });
    mockApiClient.getWallets.mockResolvedValue({
      wallets: [{ walletId: "existing-wallet-id" }],
    });

    mockApiClient.getWalletAccounts.mockResolvedValue({
      accounts: [
        {
          address: "evm-address-recovered",
          addressFormat: "ADDRESS_FORMAT_ETHEREUM",
        },
        {
          address: "sol-address-existing",
          addressFormat: "ADDRESS_FORMAT_SOLANA",
        },
      ],
    });

    const result = await createTurnkeyWallet("test@keeperhub.com", "test-org");

    expect(result.solanaAddress).toBe("sol-address-existing");
    expect(mockApiClient.createWalletAccounts).not.toHaveBeenCalled();
  });

  it("provisions EVM-only and no Solana account when the gate is disabled", async () => {
    delete process.env.SOLANA_WALLET_PROVISIONING_ENABLED;

    mockApiClient.createSubOrganization.mockResolvedValue({
      subOrganizationId: "mock-sub-org-id",
      wallet: {
        walletId: "mock-wallet-id",
        addresses: ["evm-address-1"],
      },
    });
    mockApiClient.getWalletAccounts.mockResolvedValue({
      accounts: [
        {
          address: "evm-address-1",
          addressFormat: "ADDRESS_FORMAT_ETHEREUM",
        },
      ],
    });

    const result = await createTurnkeyWallet("test@keeperhub.com", "test-org");

    expect(result.solanaAddress).toBeNull();
    const request = mockApiClient.createSubOrganization.mock.calls[0][0];
    expect(request.wallet.accounts).toHaveLength(1);
    expect(request.wallet.accounts[0].addressFormat).toBe(
      "ADDRESS_FORMAT_ETHEREUM"
    );
    expect(mockApiClient.createWalletAccounts).not.toHaveBeenCalled();
  });
});

describe("turnkey-operations - fetchOrCreateSolanaWalletAddress", () => {
  const SOLANA_ACCOUNT = {
    address: "sol-address",
    addressFormat: "ADDRESS_FORMAT_SOLANA",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockApiClientInstance.getWalletAccounts.mockReset();
    mockApiClientInstance.createWalletAccounts.mockReset();
  });

  it("returns an existing account without creating one", async () => {
    mockApiClientInstance.getWalletAccounts.mockResolvedValue({
      accounts: [SOLANA_ACCOUNT],
    });

    const address = await fetchOrCreateSolanaWalletAddress(
      mockApiClientInstance as never,
      "sub-org",
      "wallet"
    );

    expect(address).toBe("sol-address");
    expect(mockApiClientInstance.createWalletAccounts).not.toHaveBeenCalled();
  });

  it("recovers when a concurrent caller created the account first", async () => {
    // Nothing serialises provisioning, so the loser of the race sees an empty
    // read, then a create that fails because the account already exists. The
    // derivation path is fixed, so the winner's address is the same one this
    // caller would have produced - failing here would fail a step that has a
    // perfectly usable address.
    mockApiClientInstance.getWalletAccounts
      .mockResolvedValueOnce({ accounts: [] })
      .mockResolvedValueOnce({ accounts: [SOLANA_ACCOUNT] });
    mockApiClientInstance.createWalletAccounts.mockRejectedValue(
      new Error("wallet account already exists at path m/44'/501'/0'/0'")
    );

    const address = await fetchOrCreateSolanaWalletAddress(
      mockApiClientInstance as never,
      "sub-org",
      "wallet"
    );

    expect(address).toBe("sol-address");
  });

  it("surfaces the create failure when no account exists afterwards", async () => {
    mockApiClientInstance.getWalletAccounts.mockResolvedValue({ accounts: [] });
    mockApiClientInstance.createWalletAccounts.mockRejectedValue(
      new Error("turnkey rejected the request")
    );

    await expect(
      fetchOrCreateSolanaWalletAddress(
        mockApiClientInstance as never,
        "sub-org",
        "wallet"
      )
    ).rejects.toThrow("turnkey rejected the request");
  });

  it("throws when create succeeds but no account comes back", async () => {
    mockApiClientInstance.getWalletAccounts.mockResolvedValue({ accounts: [] });
    mockApiClientInstance.createWalletAccounts.mockResolvedValue({});

    await expect(
      fetchOrCreateSolanaWalletAddress(
        mockApiClientInstance as never,
        "sub-org",
        "wallet"
      )
    ).rejects.toThrow("No Solana address available");
  });
});

describe("turnkey-operations - createOrFindEvmSubOrg", () => {
  const EVM = { addressFormat: "ADDRESS_FORMAT_ETHEREUM", address: "0xevm" };
  beforeEach(() => {
    for (const fn of Object.values(mockApiClientInstance)) {
      fn.mockReset();
    }
    process.env.TURNKEY_ORGANIZATION_ID = "mock-org-id";
    process.env.TURNKEY_API_PUBLIC_KEY = "mock-public-key";
    process.env.TURNKEY_API_PRIVATE_KEY = "mock-private-key";
    mockApiClientInstance.getWalletAccounts.mockResolvedValue({
      accounts: [EVM],
    });
  });

  it("tells a create call with no clear answer from one Turnkey refused", async () => {
    mockApiClientInstance.getSubOrgIds.mockResolvedValue({
      organizationIds: [],
    });
    mockApiClientInstance.createSubOrganization.mockRejectedValueOnce(
      new Error("socket hang up for a@x.test")
    );
    const unanswered = (await createOrFindEvmSubOrg(
      "a@x.test",
      "org-1-wallet-r1"
    ).catch((e: unknown) => e)) as Error;
    expect(unanswered).toBeInstanceOf(TurnkeyCreateUnansweredError);
    // Turnkey's text may echo the recovery email: none of it is kept.
    expect(unanswered.message).not.toContain("a@x.test");
    expect(unanswered.cause).toBeUndefined();
    // Safe network detail is kept: a code, or a bare HTTP status line.
    mockApiClientInstance.createSubOrganization.mockRejectedValueOnce(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("reset by a@x.test"), {
          code: "ECONNRESET",
        }),
      })
    );
    await expect(
      createOrFindEvmSubOrg("a@x.test", "org-1-wallet-r1")
    ).rejects.toThrow("(TypeError ECONNRESET)");
    mockApiClientInstance.createSubOrganization.mockRejectedValueOnce(
      new Error("502 Bad Gateway")
    );
    await expect(
      createOrFindEvmSubOrg("a@x.test", "org-1-wallet-r1")
    ).rejects.toThrow("(Error 502)");
    // Unsafe parts are dropped: an email in a code, or text after the status.
    mockApiClientInstance.createSubOrganization.mockRejectedValueOnce(
      Object.assign(new Error("x"), { code: "a@x.test" })
    );
    const oddCode = (await createOrFindEvmSubOrg(
      "a@x.test",
      "org-1-wallet-r1"
    ).catch((e: unknown) => e)) as Error;
    expect(oddCode.message).not.toContain("a@x.test");
    mockApiClientInstance.createSubOrganization.mockRejectedValueOnce(
      Object.assign(new Error("x"), { name: "a@x.test" })
    );
    const oddName = (await createOrFindEvmSubOrg(
      "a@x.test",
      "org-1-wallet-r1"
    ).catch((e: unknown) => e)) as Error;
    expect(oddName.message).not.toContain("a@x.test");
    mockApiClientInstance.createSubOrganization.mockRejectedValueOnce(
      new Error("502 for Jane a@x.test")
    );
    const statusText = (await createOrFindEvmSubOrg(
      "a@x.test",
      "org-1-wallet-r1"
    ).catch((e: unknown) => e)) as Error;
    expect(statusText.message).toContain("(Error 502)");
    expect(statusText.message).not.toContain("Jane");
    mockApiClientInstance.createSubOrganization.mockRejectedValueOnce(
      new SdkThrownRequestError({ code: 7, message: "denied for a@x.test" })
    );
    const refused = (await createOrFindEvmSubOrg(
      "a@x.test",
      "org-1-wallet-r1"
    ).catch((e: unknown) => e)) as Error;
    expect(refused.message).toBe("Turnkey refused the sub-org create (code 7)");
    expect(refused.cause).toBeUndefined();
    // A refusal that repeats (a sub-org quota) is not waited on either.
    const quota = new SdkThrownRequestError({ code: 9, message: "quota" });
    mockApiClientInstance.createSubOrganization.mockRejectedValueOnce(quota);
    await expect(
      createOrFindEvmSubOrg("a@x.test", "org-1-wallet-r1")
    ).rejects.toThrow("(code 9)");
    // A server error after the create was accepted is not a refusal.
    mockApiClientInstance.createSubOrganization.mockRejectedValueOnce(
      new SdkThrownRequestError({ code: 13, message: "internal" })
    );
    await expect(
      createOrFindEvmSubOrg("a@x.test", "org-1-wallet-r1")
    ).rejects.toBeInstanceOf(TurnkeyCreateUnansweredError);
  });

  it("treats an activity the SDK stopped polling as unanswered", async () => {
    mockApiClientInstance.getSubOrgIds.mockResolvedValue({
      organizationIds: [],
    });
    mockApiClientInstance.createSubOrganization.mockResolvedValueOnce({
      activity: { status: "ACTIVITY_STATUS_PENDING" },
    });
    await expect(
      createOrFindEvmSubOrg("a@x.test", "org-1-wallet-r1")
    ).rejects.toBeInstanceOf(TurnkeyCreateUnansweredError);
    // Waiting on approvals: the sub-org may still be made.
    mockApiClientInstance.createSubOrganization.mockResolvedValueOnce({
      activity: { status: "ACTIVITY_STATUS_CONSENSUS_NEEDED" },
    });
    await expect(
      createOrFindEvmSubOrg("a@x.test", "org-1-wallet-r1")
    ).rejects.toBeInstanceOf(TurnkeyCreateUnansweredError);
    mockApiClientInstance.createSubOrganization.mockResolvedValueOnce({
      activity: { status: "ACTIVITY_STATUS_FAILED" },
    });
    const failed = await createOrFindEvmSubOrg(
      "a@x.test",
      "org-1-wallet-r1"
    ).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(TurnkeyCreateUnansweredError);
  });

  it("reuses the sub-org an earlier attempt made under the same name", async () => {
    mockApiClientInstance.getSubOrgIds.mockResolvedValue({
      organizationIds: ["existing-sub"],
    });
    mockApiClientInstance.getWallets.mockResolvedValue({
      wallets: [{ walletId: "existing-wallet" }],
    });
    const result = await createOrFindEvmSubOrg("a@x.test", "org-1-wallet-r1");
    expect(mockApiClientInstance.getSubOrgIds).toHaveBeenCalledWith({
      organizationId: "mock-org-id",
      filterType: "NAME",
      filterValue: "keeperhub-org-1-wallet-r1",
    });
    expect(mockApiClientInstance.createSubOrganization).not.toHaveBeenCalled();
    expect(result).toEqual({
      subOrgId: "existing-sub",
      walletId: "existing-wallet",
      privateKeyId: "",
      walletAddress: "0xevm",
      solanaAddress: null,
    });
  });

  it("creates an EVM-only sub-org when none has the name", async () => {
    mockApiClientInstance.getSubOrgIds.mockResolvedValue({
      organizationIds: [],
    });
    mockApiClientInstance.createSubOrganization.mockResolvedValue({
      subOrganizationId: "new-sub",
      wallet: { walletId: "new-wallet" },
    });
    const result = await createOrFindEvmSubOrg("a@x.test", "org-1-wallet-r2");
    const request =
      mockApiClientInstance.createSubOrganization.mock.calls[0][0];
    expect(request.subOrganizationName).toBe("keeperhub-org-1-wallet-r2");
    expect(request.rootUsers[0].userEmail).toBe("a@x.test");
    expect(
      request.wallet.accounts.map(
        (a: { addressFormat: string }) => a.addressFormat
      )
    ).toEqual(["ADDRESS_FORMAT_ETHEREUM"]);
    expect(result.subOrgId).toBe("new-sub");
  });

  it("throws, creating nothing, when the name lookup fails", async () => {
    mockApiClientInstance.getSubOrgIds.mockRejectedValue(new Error("down"));
    await expect(
      createOrFindEvmSubOrg("a@x.test", "org-1-wallet-r3")
    ).rejects.toThrow("down");
    expect(mockApiClientInstance.createSubOrganization).not.toHaveBeenCalled();
  });
});

describe("turnkey-operations - sub-org root user email", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TURNKEY_API_PUBLIC_KEY = "mock-public-key";
    process.env.TURNKEY_API_PRIVATE_KEY = "mock-private-key";
  });

  it("reads the user our key signs as in the sub-org", async () => {
    mockApiClientInstance.getWhoami.mockResolvedValue({ userId: "tk_user" });
    mockApiClientInstance.getUser.mockResolvedValue({
      user: { userId: "tk_user", userEmail: "old@example.com" },
    });

    expect(await getTurnkeyRootUser("sub_1")).toEqual({
      userId: "tk_user",
      email: "old@example.com",
    });
    expect(mockApiClientInstance.getWhoami).toHaveBeenCalledWith({
      organizationId: "sub_1",
    });
    expect(mockApiClientInstance.getUser).toHaveBeenCalledWith({
      organizationId: "sub_1",
      userId: "tk_user",
    });
  });

  it("reads a user without an email as null", async () => {
    mockApiClientInstance.getWhoami.mockResolvedValue({ userId: "tk_user" });
    mockApiClientInstance.getUser.mockResolvedValue({
      user: { userId: "tk_user" },
    });

    expect((await getTurnkeyRootUser("sub_1")).email).toBeNull();
  });

  it("gives up on an email update after 10 seconds", async () => {
    vi.useFakeTimers();
    try {
      mockApiClientInstance.updateUserEmail.mockReturnValue(
        new Promise(() => undefined)
      );
      const pending = updateTurnkeyUserEmail("sub_1", "tk_user", "x@y.io");
      const settled = expect(pending).rejects.toThrow("Timeout after 10000ms");
      await vi.advanceTimersByTimeAsync(10_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it("sets the user's email in the sub-org", async () => {
    mockApiClientInstance.updateUserEmail.mockResolvedValue({});

    await updateTurnkeyUserEmail("sub_1", "tk_user", "new@example.com");

    expect(mockApiClientInstance.updateUserEmail).toHaveBeenCalledWith({
      organizationId: "sub_1",
      userId: "tk_user",
      userEmail: "new@example.com",
    });
  });
});
