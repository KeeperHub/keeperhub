import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  halt: vi.fn(),
  sponsored: vi.fn(),
  signer: vi.fn(),
  trySponsorship: false,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/execute/org-halt-gate", () => ({
  orgHaltRefusal: (...args: unknown[]) => Promise.resolve(h.halt(...args)),
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  initializeSolanaWallet: vi.fn(),
  initializeWalletSigner: h.signer,
  getOrganizationWalletAddress: () =>
    Promise.resolve("0x2222222222222222222222222222222222222222"),
}));
vi.mock("@/lib/web3/chain-adapter", () => ({ getChainAdapter: vi.fn() }));
vi.mock("@/lib/web3/resolve-org-context", () => ({
  resolveOrganizationContext: () =>
    Promise.resolve({ success: true, organizationId: "org-1", userId: "u1" }),
}));
vi.mock("@/lib/rpc/send-provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/send-provider")>()),
  resolveWriteRpc: () =>
    Promise.resolve({
      ok: true,
      rpc: {
        rpcManager: {},
        rpcClient: {},
        rpcUrl: "https://rpc.example",
        relayRequested: false,
      },
    }),
}));
vi.mock("@/lib/safe/signer-resolver", () => ({
  SIGNER_MODE: { EOA: "eoa", SAFE: "safe", SAFE_ROLE: "safe-role" },
  resolveSignerForNode: () => Promise.resolve({ kind: "eoa" }),
}));
vi.mock("@/lib/web3/sponsorship-eligibility", () => ({
  shouldTrySponsorship: () => h.trySponsorship,
}));
vi.mock("@/lib/web3/sponsored-transaction-manager", () => ({
  executeSponsoredTransaction: h.sponsored,
}));
vi.mock("@/lib/web3/gas-preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/gas-preflight")>()),
  preflightGasBalance: () => Promise.resolve({ affordable: true }),
}));
vi.mock("@/lib/web3/transaction-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/transaction-manager")>()),
  withNonceSession: (
    _context: unknown,
    _wallet: string,
    run: (session: unknown) => unknown
  ) => run({}),
}));

import { transferFundsCore } from "@/plugins/web3/steps/transfer-funds-core";

const HALTED = {
  success: false,
  error: "halted",
  errorClass: "user",
  broadcastAttempted: false,
};
const send = () =>
  transferFundsCore({
    network: "1",
    amount: "0.01",
    recipientAddress: "0x1111111111111111111111111111111111111111",
    _context: { organizationId: "org-1" },
  });

describe("transferFundsCore while the organization is halted", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.halt.mockReset();
    h.sponsored.mockRejectedValue(new Error("stop here"));
    h.signer.mockRejectedValue(new Error("stop here"));
  });

  it.each([
    ["sponsored", true, h.sponsored],
    ["direct", false, h.signer],
  ])(
    "a %s transfer reaches the wallet only when not halted",
    async (_name, sponsored, wallet) => {
      h.trySponsorship = sponsored;
      await send();
      expect(wallet).toHaveBeenCalledTimes(1);

      h.sponsored.mockClear();
      h.signer.mockClear();
      h.halt.mockReturnValue(HALTED);
      expect(await send()).toEqual(HALTED);
      expect(wallet).not.toHaveBeenCalled();
      expect(h.signer).not.toHaveBeenCalled();
    }
  );
});
