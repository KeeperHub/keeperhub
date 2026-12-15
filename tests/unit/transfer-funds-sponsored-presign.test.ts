import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));

const { WALLET, RPC_MANAGER, mocks } = vi.hoisted(() => ({
  WALLET: "0x2c9F694183A4240B6431771F6c714a8106179dF5",
  RPC_MANAGER: { id: "rpc-manager" },
  mocks: { refuse: vi.fn(), sponsored: vi.fn(), adapter: vi.fn() },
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
vi.mock("@/lib/org-wallets/preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-wallets/preflight")>()),
  refuseSponsoredSpend: (...args: unknown[]) => mocks.refuse(...args),
}));

import { transferFundsCore } from "@/plugins/web3/steps/transfer-funds-core";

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
