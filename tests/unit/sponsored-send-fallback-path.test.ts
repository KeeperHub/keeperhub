import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  ethSendTransaction: vi.fn(),
  getSendTransactionStatus: vi.fn(),
  checkGasCredits: vi.fn(),
  createSponsoredClient: vi.fn(),
  isSponsorshipSupported: vi.fn(),
}));

vi.mock("@/lib/turnkey/agentic-wallet", () => ({
  getTurnkeyClientForOrg: () => ({
    apiClient: () => ({
      ethSendTransaction: mocks.ethSendTransaction,
      getSendTransactionStatus: mocks.getSendTransactionStatus,
    }),
  }),
}));
vi.mock("@/lib/billing/gas-credits", () => ({
  checkGasCredits: mocks.checkGasCredits,
  recordGasUsage: vi.fn(),
  getGasTokenPriceUsd: vi.fn(),
}));
vi.mock("@/lib/web3/sponsorship-feature-flag", () => ({
  isGasSponsorshipEnabled: () => true,
}));
vi.mock("@/lib/web3/sponsored-client", () => ({
  createSponsoredClient: mocks.createSponsoredClient,
}));
vi.mock("@/lib/web3/turnkey-sponsorship-config", () => ({
  isSponsorshipSupported: mocks.isSponsorshipSupported,
  toCaip2: (chainId: number) => `eip155:${chainId}`,
}));
vi.mock("@/lib/sleep", () => ({ sleep: () => Promise.resolve() }));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    TRANSACTION: "transaction",
    EXTERNAL_SERVICE: "external_service",
    NETWORK_RPC: "network_rpc",
    BILLING: "billing",
  },
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
  logUserError: vi.fn(),
}));

import type { EvmRpcClient } from "@/lib/rpc/engine";
import { resolveSponsoredSendError } from "@/lib/web3/sponsored-send-error";
import { executeSponsoredContractTransaction } from "@/lib/web3/sponsored-transaction-manager";

const WALLET = "0x1111111111111111111111111111111111111111";
const TARGET = "0x2222222222222222222222222222222222222222";

const rpc = {
  activeEndpoint: () => ({ url: new URL("https://rpc.example.com") }),
} as unknown as EvmRpcClient;

function send(): Promise<unknown> {
  return executeSponsoredContractTransaction({
    organizationId: "org-1",
    executionId: "exec-1",
    chainId: 1,
    rpc,
    walletAddress: WALLET,
    to: TARGET,
    abi: [
      {
        type: "function",
        name: "ping",
        inputs: [],
        outputs: [],
        stateMutability: "nonpayable",
      },
    ],
    functionName: "ping",
    args: [],
  });
}

// What a write step does with the outcome: null signs directly, a throw goes
// through resolveSponsoredSendError and signs directly only on fallback.
async function stepRoute(): Promise<
  | { route: "direct" }
  | { route: "failed"; broadcastAttempted: boolean; errorClass?: string }
> {
  try {
    const result = await send();
    if (result === null) {
      return { route: "direct" };
    }
    throw new Error("unexpected sponsored success");
  } catch (error) {
    const decision = resolveSponsoredSendError(error, {
      logPrefix: "[Test]",
      actionName: "write-contract",
      chainId: 1,
    });
    if (decision.fallback) {
      return { route: "direct" };
    }
    return {
      route: "failed",
      broadcastAttempted: decision.broadcastAttempted,
      errorClass: decision.errorClass,
    };
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isSponsorshipSupported.mockReturnValue(true);
  mocks.checkGasCredits.mockResolvedValue({ allowed: true });
  mocks.createSponsoredClient.mockResolvedValue({
    subOrgId: "sub-org-1",
    walletAddress: WALLET,
  });
  mocks.ethSendTransaction.mockResolvedValue({
    sendTransactionStatusId: "status-1",
  });
});

describe("sponsored send, end to end through the manager", () => {
  it("signs directly when the chain is not sponsored, without calling Turnkey", async () => {
    mocks.isSponsorshipSupported.mockReturnValue(false);
    expect(await stepRoute()).toEqual({ route: "direct" });
    expect(mocks.ethSendTransaction).not.toHaveBeenCalled();
  });

  it("signs directly when gas credits are used up, without calling Turnkey", async () => {
    mocks.checkGasCredits.mockResolvedValue({ allowed: false });
    expect(await stepRoute()).toEqual({ route: "direct" });
    expect(mocks.ethSendTransaction).not.toHaveBeenCalled();
  });

  it("signs directly when no sponsored client can be made", async () => {
    mocks.createSponsoredClient.mockResolvedValue(null);
    expect(await stepRoute()).toEqual({ route: "direct" });
    expect(mocks.ethSendTransaction).not.toHaveBeenCalled();
  });

  it.each(["FAILED", "REJECTED"])(
    "signs directly after Turnkey ends a send as %s before sending",
    async (txStatus) => {
      mocks.getSendTransactionStatus.mockResolvedValue({ txStatus, eth: {} });
      expect(await stepRoute()).toEqual({ route: "direct" });
    }
  );

  it.each(["DROPPED", "TIMEOUT", "REVERTED"])(
    "never signs directly after a send ends as %s with no hash",
    async (txStatus) => {
      mocks.getSendTransactionStatus.mockResolvedValue({ txStatus, eth: {} });
      expect(await stepRoute()).toEqual({
        route: "failed",
        broadcastAttempted: true,
        errorClass: "provider",
      });
    }
  );

  it("never signs directly when the send request's outcome is unknown", async () => {
    mocks.ethSendTransaction.mockRejectedValue(new Error("fetch failed"));
    expect(await stepRoute()).toEqual({
      route: "failed",
      broadcastAttempted: true,
      errorClass: "provider",
    });
  });

  it("never signs directly after a revert with a hash, and reports it as the user's", async () => {
    mocks.getSendTransactionStatus.mockResolvedValue({
      txStatus: "FAILED",
      eth: { txHash: `0x${"ab".repeat(32)}` },
      txError: "execution reverted",
    });
    const route = await stepRoute();
    expect(route.route).toBe("failed");
    expect(route).toMatchObject({ broadcastAttempted: true });
    expect(route).not.toHaveProperty("errorClass", "provider");
  });
});
