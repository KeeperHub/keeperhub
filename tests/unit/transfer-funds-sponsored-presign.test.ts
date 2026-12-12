import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/org-wallets/run-wallet", async () =>
  (await import("../mocks/step-mocks")).primaryRunWallet()
);
vi.mock("@/lib/org-wallets/fallback", async () =>
  (await import("../mocks/step-mocks")).noWalletFallback()
);
vi.mock("@/lib/db", () => ({ db: {} }));

const { WALLET, RPC_MANAGER, mocks } = vi.hoisted(() => ({
  WALLET: "0x2c9F694183A4240B6431771F6c714a8106179dF5",
  RPC_MANAGER: {
    id: "rpc-manager",
    // The direct path's native balance read: 100 ETH.
    executeWithFailover: (
      fn: (p: { getBalance: () => Promise<bigint> }) => unknown
    ) =>
      fn({
        getBalance: () => Promise.resolve(BigInt("100000000000000000000")),
      }),
  },
  mocks: {
    refuse: vi.fn(),
    sponsored: vi.fn(),
    adapter: vi.fn(),
    preflight: vi.fn(),
    // [txContext, walletAddress] of each nonce session opened.
    sessions: [] as [unknown, unknown][],
  },
}));
const RECIPIENT = "0x1111111111111111111111111111111111111111";

vi.mock("@/lib/web3/resolve-org-context", () => ({
  resolveOrganizationContext: vi.fn().mockResolvedValue({
    success: true,
    organizationId: "org-1",
    userId: "u1",
  }),
}));
vi.mock("@/lib/rpc/send-provider", () => ({
  resolveWriteRpc: vi.fn().mockResolvedValue({
    ok: true,
    rpc: {
      rpcManager: RPC_MANAGER,
      rpcUrl: "https://rpc.example.com",
      relayRequested: false,
    },
  }),
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: vi.fn().mockResolvedValue(WALLET),
  initializeWalletSigner: vi.fn(),
  initializeSolanaWallet: vi.fn(),
}));
vi.mock("@/lib/safe/signer-resolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/safe/signer-resolver")>()),
  resolveSignerForNode: vi
    .fn()
    .mockResolvedValue({ kind: "eoa", ownerAddress: WALLET }),
}));
vi.mock("@/lib/web3/sponsorship-eligibility", () => ({
  shouldTrySponsorship: () => true,
}));
vi.mock("@/lib/web3/sponsored-transaction-manager", () => ({
  executeSponsoredTransaction: (...args: unknown[]) => mocks.sponsored(...args),
}));
vi.mock("@/lib/web3/chain-adapter", () => ({
  getChainAdapter: (...args: unknown[]) => mocks.adapter(...args),
}));
vi.mock("@/lib/web3/gas-preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/gas-preflight")>()),
  preflightGasBalance: (...args: unknown[]) => mocks.preflight(...args),
}));
vi.mock("@/lib/web3/transaction-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/transaction-manager")>()),
  withNonceSession: (
    txContext: unknown,
    walletAddress: unknown,
    fn: (session: unknown) => unknown
  ) => {
    mocks.sessions.push([txContext, walletAddress]);
    return fn({ id: "mock-session" });
  },
}));
vi.mock("@/lib/org-wallets/preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-wallets/preflight")>()),
  refuseSponsoredSpend: (...args: unknown[]) => mocks.refuse(...args),
}));

import { WALLET_SOURCE } from "@/lib/org-wallets/constants";
import { initializeWalletSigner } from "@/lib/web3/wallet-helpers";
import { transferFundsCore } from "@/plugins/web3/steps/transfer-funds-core";
import { walletForSpendSpy } from "../mocks/step-mocks";

describe("transferFundsCore pre-sign check on the sponsored route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("ends the step on a refusal, checking the value from the wallet", async () => {
    mocks.refuse.mockResolvedValueOnce({
      success: false,
      error: "Insufficient ETH balance. Have: 0.5, Need: 1.0",
      broadcastAttempted: false,
    });

    const result = await transferFundsCore({
      network: "1",
      amount: "1.0",
      recipientAddress: RECIPIENT,
      _context: { organizationId: "org-1" },
    });

    expect(result).toEqual({
      success: false,
      error: "Insufficient ETH balance. Have: 0.5, Need: 1.0",
      broadcastAttempted: false,
    });
    expect(mocks.sponsored).not.toHaveBeenCalled();
    expect(mocks.adapter).not.toHaveBeenCalled();
    expect(mocks.refuse).toHaveBeenCalledWith(
      RPC_MANAGER,
      {
        chainId: 1,
        from: WALLET,
        to: RECIPIENT,
        data: "0x",
        valueWei: BigInt("1000000000000000000"),
        token: null,
      },
      expect.objectContaining({
        actionName: "transfer-funds",
        revertPrefix: "Transaction failed",
      })
    );
  });

  it("goes on to the sponsored send when the check passes", async () => {
    mocks.refuse.mockResolvedValueOnce(null);
    mocks.sponsored.mockRejectedValueOnce(new Error("stop here"));
    await transferFundsCore({
      network: "1",
      amount: "1.0",
      recipientAddress: RECIPIENT,
      _context: { organizationId: "org-1" },
    }).catch(() => undefined);
    expect(mocks.sponsored).toHaveBeenCalledTimes(1);
  });
});

describe("transferFundsCore - fallback wallet", () => {
  const BACKUP = "0x4444444444444444444444444444444444444444";
  const BACKUP_WALLET = {
    id: "wallet-backup",
    address: BACKUP,
    turnkeySubOrgId: "sub-backup",
    isPrimary: false,
    source: WALLET_SOURCE.FALLBACK,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessions.length = 0;
  });

  it("checks, sponsors, signs and sends with the fallback wallet the check picks", async () => {
    walletForSpendSpy.mockImplementationOnce(() =>
      Promise.resolve({ ok: true as const, wallet: BACKUP_WALLET })
    );
    mocks.refuse.mockResolvedValueOnce(null);
    // The sponsored send declines (null), so the step goes on to sign directly.
    mocks.sponsored.mockResolvedValueOnce(null);
    mocks.preflight.mockResolvedValueOnce({ affordable: true });
    const signer = { id: "signer" };
    vi.mocked(initializeWalletSigner).mockResolvedValueOnce(signer as never);
    const sendTransaction = vi.fn().mockResolvedValue({
      hash: "0xtxhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
    });
    mocks.adapter.mockReturnValueOnce({
      sendTransaction,
      getTransactionUrl: () => Promise.resolve("https://etherscan.io/tx/0x"),
    });

    const result = await transferFundsCore({
      network: "1",
      amount: "1.0",
      recipientAddress: RECIPIENT,
      _context: { organizationId: "org-1" },
    });

    expect(result).toMatchObject({
      success: true,
      transactionHash: "0xtxhash",
    });
    expect(mocks.refuse.mock.calls[0]?.[1]).toMatchObject({ from: BACKUP });
    expect(mocks.sponsored.mock.calls[0]?.[0]).toMatchObject({
      wallet: BACKUP_WALLET,
      walletAddress: BACKUP,
    });
    expect(mocks.preflight.mock.calls[0]?.[0]).toMatchObject({
      holderAddress: BACKUP,
    });
    expect(mocks.sessions).toEqual([
      [expect.objectContaining({ wallet: BACKUP_WALLET }), BACKUP],
    ]);
    expect(vi.mocked(initializeWalletSigner).mock.calls[0]?.[3]).toEqual(
      BACKUP_WALLET
    );
    expect(sendTransaction.mock.calls[0]?.[0]).toBe(signer);
  });

  it("gives the fallback check the step's own gas settings", async () => {
    let need: { gas?: Record<string, unknown> } | null = null;
    walletForSpendSpy.mockImplementationOnce(async (input) => {
      need = (await input.need()) as typeof need;
      return { ok: true as const, wallet: input.chosen };
    });
    mocks.refuse.mockResolvedValueOnce({ success: false, error: "stop here" });

    await transferFundsCore({
      network: "1",
      amount: "1.0",
      recipientAddress: RECIPIENT,
      gasLimitMultiplier: "1.5",
      _context: { organizationId: "org-1" },
    });

    expect(need).toMatchObject({ gas: { multiplierOverride: 1.5 } });
  });
});
