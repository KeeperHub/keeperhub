import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockCheckGasCredits = vi.fn();
const mockRecordGasUsage = vi.fn();
const mockGetGasTokenPriceUsd = vi.fn();

vi.mock("@/lib/billing/gas-credits", () => ({
  checkGasCredits: (...args: unknown[]) => mockCheckGasCredits(...args),
  recordGasUsage: (...args: unknown[]) => mockRecordGasUsage(...args),
  getGasTokenPriceUsd: (...args: unknown[]) => mockGetGasTokenPriceUsd(...args),
}));

vi.mock("@/lib/web3/sponsorship-feature-flag", () => ({
  isGasSponsorshipEnabled: vi.fn().mockReturnValue(true),
}));

const mockIsTestnetChain = vi.fn();

vi.mock("@/lib/web3/chainlink-feeds", () => ({
  isTestnetChain: (...args: unknown[]) => mockIsTestnetChain(...args),
}));

const mockIsSponsorshipSupported = vi.fn();

vi.mock("@/lib/web3/turnkey-sponsorship-config", () => ({
  isSponsorshipSupported: (...args: unknown[]) =>
    mockIsSponsorshipSupported(...args),
}));

const mockCreateSponsoredClient = vi.fn();
vi.mock("@/lib/web3/sponsored-client", () => ({
  createSponsoredClient: (...args: unknown[]) =>
    mockCreateSponsoredClient(...args),
}));

const mockSubmitTurnkeySponsoredTransaction = vi.fn();
vi.mock("@/lib/web3/turnkey-sponsored-tx", () => ({
  submitTurnkeySponsoredTransaction: (...args: unknown[]) =>
    mockSubmitTurnkeySponsoredTransaction(...args),
}));

// Receipt reads are keyed by endpoint so a test can make one endpoint fail and
// another answer, which is the whole point of trying more than one.
const mockWaitForTransactionReceipt = vi.fn();

type MockTransport = () => { value: { url: string } };

vi.mock("viem", () => ({
  createPublicClient: ({ transport }: { transport: MockTransport }) => ({
    waitForTransactionReceipt: (args: Record<string, unknown>) =>
      mockWaitForTransactionReceipt({ ...args, url: transport().value.url }),
  }),
  encodeFunctionData: () => "0xencoded",
  http: (url: string) => () => ({ request: vi.fn(), value: { url } }),
  fallback: (transports: MockTransport[]) => transports[0],
  BaseError: class BaseError extends Error {},
  HttpRequestError: class HttpRequestError extends Error {},
  TimeoutError: class TimeoutError extends Error {},
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    TRANSACTION: "transaction",
    NETWORK_RPC: "network_rpc",
    BILLING: "billing",
  },
  logSystemError: vi.fn(),
}));

const mockIncrementCounter = vi.fn();

vi.mock("@/lib/metrics", () => ({
  getMetricsCollector: () => ({
    incrementCounter: (...args: unknown[]) => mockIncrementCounter(...args),
  }),
}));

vi.mock("@/lib/metrics/types", () => ({
  MetricNames: {
    SPONSORSHIP_TRANSACTIONS_TOTAL: "sponsorship.transactions.total",
    SPONSORSHIP_GAS_USED_TOTAL: "sponsorship.gas_used.total",
    SPONSORSHIP_GAS_COST_USD_MICRO_TOTAL:
      "sponsorship.gas_cost_usd_micro.total",
  },
}));

// Billing reads go through KeeperHub's endpoints; the client is built per test.
const mockPlatformEvm = vi.fn();
vi.mock("@/lib/rpc/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/engine")>()),
  rpc: { evm: (...args: unknown[]) => mockPlatformEvm(...args) },
}));

import type { EvmRpcClient } from "@/lib/rpc/engine";
import { SecretUrl } from "@/lib/rpc/engine/secret-url";
import {
  RpcChainType,
  type RpcEndpoint,
  RpcEndpointRole,
  RpcOrigin,
  type RpcRoute,
  RpcTransport,
} from "@/lib/rpc/engine/types";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import {
  executeSponsoredContractTransaction,
  executeSponsoredTransaction,
} from "@/lib/web3/sponsored-transaction-manager";
import { isGasSponsorshipEnabled } from "@/lib/web3/sponsorship-feature-flag";
import {
  isSponsoredTxPendingError,
  isSponsoredTxRevertError,
  type SponsoredTxPendingError,
} from "@/lib/web3/turnkey-revert";

const PRIMARY_URL = "https://rpc.example.com";
const PLATFORM_BILLING_URL = "https://billing.keeperhub.example.com";
const FALLBACK_URL = "https://fallback.example.com";

function endpoint(
  url: string,
  origin: RpcOrigin,
  role: RpcEndpointRole
): RpcEndpoint {
  return {
    origin,
    role,
    transport: RpcTransport.HTTP,
    url: SecretUrl.parse(url),
    configId: null,
    configName: null,
  };
}

function evmClient(
  primaryUrl: string,
  fallbackUrl?: string,
  origin: RpcOrigin = RpcOrigin.PLATFORM
): EvmRpcClient {
  const route: RpcRoute = {
    key: "test-route",
    chain: {
      chainId: 11_155_111,
      name: "sepolia",
      chainType: RpcChainType.EVM,
      isEnabled: true,
    },
    transport: RpcTransport.HTTP,
    primary: endpoint(primaryUrl, origin, RpcEndpointRole.PRIMARY),
    fallback: fallbackUrl
      ? endpoint(fallbackUrl, origin, RpcEndpointRole.FALLBACK)
      : undefined,
    organizationId: origin === RpcOrigin.ORG ? "org_1" : null,
    ownRpcOnly: false,
    notices: [],
    broadcast: [],
  };
  return {
    route,
    manager: {} as RpcProviderManager,
    telemetry: {
      attempt: vi.fn(),
      failure: vi.fn(),
      success: vi.fn(),
      latency: vi.fn(),
      errorType: vi.fn(),
      failover: vi.fn(),
      recovery: vi.fn(),
      bothFailed: vi.fn(),
      event: vi.fn(),
    },
    activeEndpoint: () => route.primary,
  };
}

const baseTxParams = {
  organizationId: "org_1",
  executionId: "exec_1",
  chainId: 11_155_111,
  rpc: evmClient(PRIMARY_URL, FALLBACK_URL),
  walletAddress: "0xwallet",
  to: "0xrecipient",
};

const baseContractParams = {
  ...baseTxParams,
  abi: [{ type: "function", name: "store", inputs: [], outputs: [] }],
  functionName: "store",
  args: [42],
};

// One rotation, no waiting: the receipt wait budget is wall-clock, so a test
// that expects it to give up would otherwise sit through the full five minutes.
const SINGLE_ROTATION = { budgetMs: 0, perEndpointMs: 50, roundDelayMs: 0 };
// Room for one real attempt, then stop.
const SINGLE_ROTATION_WITH_TIME = {
  budgetMs: 40,
  perEndpointMs: 20,
  roundDelayMs: 50,
};

const blockedRpcUrls: [string, string][] = [
  ["loopback hostname", "http://localhost:8548"],
  ["loopback IP literal", "http://127.0.0.1:8548"],
  ["RFC1918 private range", "http://10.0.0.5:8545"],
  ["IPv6 loopback", "http://[::1]:8548"],
  ["IPv6 unique-local range", "http://[fc00::1]:8548"],
];

function setupSuccessfulSponsorship(): void {
  mockIsSponsorshipSupported.mockReturnValue(true);
  mockIsTestnetChain.mockReturnValue(false);
  mockCheckGasCredits.mockResolvedValue({
    allowed: true,
    remainingCents: 500,
  });
  mockCreateSponsoredClient.mockResolvedValue({
    subOrgId: "suborg-123",
    walletAddress: "0xwallet",
    chainId: 11_155_111,
  });
  mockSubmitTurnkeySponsoredTransaction.mockResolvedValue({
    txHash: "0xtxhash",
    sendTransactionStatusId: "status-1",
  });
  mockWaitForTransactionReceipt.mockResolvedValue({
    status: "success",
    gasUsed: BigInt(21_000),
    effectiveGasPrice: BigInt(1_000_000_000),
  });
  mockGetGasTokenPriceUsd.mockResolvedValue(2000);
  mockRecordGasUsage.mockResolvedValue(undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isGasSponsorshipEnabled).mockReturnValue(true);
  mockPlatformEvm.mockResolvedValue(evmClient(PLATFORM_BILLING_URL));
});

describe("executeSponsoredTransaction", () => {
  it("returns null when gas sponsorship is disabled", async () => {
    vi.mocked(isGasSponsorshipEnabled).mockReturnValue(false);

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).toBeNull();
    expect(mockCheckGasCredits).not.toHaveBeenCalled();
    expect(mockCreateSponsoredClient).not.toHaveBeenCalled();
  });

  it("returns null when chain is not supported", async () => {
    mockIsSponsorshipSupported.mockReturnValue(false);

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).toBeNull();
  });

  it("returns null when gas credits are exhausted", async () => {
    mockIsSponsorshipSupported.mockReturnValue(true);
    mockCheckGasCredits.mockResolvedValue({
      allowed: false,
      reason: "Gas credits exhausted for current billing period",
    });

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).toBeNull();
    expect(mockCreateSponsoredClient).not.toHaveBeenCalled();
  });

  it("returns null when client preflight fails (non-Turnkey wallet)", async () => {
    mockIsSponsorshipSupported.mockReturnValue(true);
    mockCheckGasCredits.mockResolvedValue({
      allowed: true,
      remainingCents: 500,
    });
    mockCreateSponsoredClient.mockResolvedValue(null);

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).toBeNull();
    expect(mockSubmitTurnkeySponsoredTransaction).not.toHaveBeenCalled();
  });

  it("returns null when Turnkey rejects the activity", async () => {
    setupSuccessfulSponsorship();
    mockSubmitTurnkeySponsoredTransaction.mockResolvedValue(null);

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).toBeNull();
  });

  it("returns result on successful sponsorship", async () => {
    setupSuccessfulSponsorship();

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).not.toBeNull();
    expect(result?.success).toBe(true);
    expect(result?.transactionHash).toBe("0xtxhash");
    expect(result?.sponsored).toBe(true);
  });

  // gasUsed feeds output.gasUsed, which finalize sums into
  // workflow_executions.gas_used_wei. It must be the fee, like the direct path.
  it("returns gasUsed as the wei fee and gasUsedUnits as the unit count", async () => {
    setupSuccessfulSponsorship();

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result?.gasUsed).toBe("21000000000000");
    expect(result?.gasUsedUnits).toBe("21000");
    expect(result?.effectiveGasPrice).toBe("1000000000");
  });

  it("records gas usage after confirmation", async () => {
    setupSuccessfulSponsorship();

    await executeSponsoredTransaction(baseTxParams);

    expect(mockRecordGasUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org_1",
        chainId: 11_155_111,
        txHash: "0xtxhash",
        gasUsed: BigInt(21_000),
        gasPrice: BigInt(1_000_000_000),
        ethPriceUsd: 2000,
      })
    );
  });

  it("forwards value and data to the Turnkey wrapper", async () => {
    setupSuccessfulSponsorship();

    await executeSponsoredTransaction({
      ...baseTxParams,
      value: BigInt(1234),
      data: "0xdead",
    });

    expect(mockSubmitTurnkeySponsoredTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        subOrgId: "suborg-123",
        walletAddress: "0xwallet",
        chainId: 11_155_111,
        to: "0xrecipient",
        value: BigInt(1234),
        data: "0xdead",
      })
    );
  });

  it("still returns result when recordGasUsage fails", async () => {
    setupSuccessfulSponsorship();
    mockRecordGasUsage.mockRejectedValue(new Error("DB error"));

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).not.toBeNull();
    expect(result?.success).toBe(true);
  });

  it("passes chainId to getGasTokenPriceUsd", async () => {
    setupSuccessfulSponsorship();
    const mainnetParams = { ...baseTxParams, chainId: 8453 };

    await executeSponsoredTransaction(mainnetParams);

    expect(mockGetGasTokenPriceUsd).toHaveBeenCalledWith(8453);
  });

  it("records gas usage with zero price on testnet chains", async () => {
    setupSuccessfulSponsorship();
    mockIsTestnetChain.mockReturnValue(true);

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).not.toBeNull();
    expect(result?.success).toBe(true);
    expect(mockGetGasTokenPriceUsd).not.toHaveBeenCalled();
    expect(mockRecordGasUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org_1",
        chainId: 11_155_111,
        ethPriceUsd: 0,
      })
    );
  });

  it("still emits transaction and gas_used metrics on testnet", async () => {
    setupSuccessfulSponsorship();
    mockIsTestnetChain.mockReturnValue(true);

    await executeSponsoredTransaction(baseTxParams);

    expect(mockIncrementCounter).toHaveBeenCalledWith(
      "sponsorship.transactions.total",
      expect.objectContaining({ chain_id: "11155111" })
    );
    expect(mockIncrementCounter).toHaveBeenCalledWith(
      "sponsorship.gas_used.total",
      expect.objectContaining({ chain_id: "11155111" }),
      21_000
    );
    expect(mockIncrementCounter).not.toHaveBeenCalledWith(
      "sponsorship.gas_cost_usd_micro.total",
      expect.anything(),
      expect.anything()
    );
  });

  it.each(blockedRpcUrls)(
    "returns null without attempting sponsorship for a %s rpcUrl",
    async (_label, rpcUrl) => {
      setupSuccessfulSponsorship();

      const result = await executeSponsoredTransaction({
        ...baseTxParams,
        rpc: evmClient(rpcUrl),
      });

      expect(result).toBeNull();
      expect(mockIsSponsorshipSupported).not.toHaveBeenCalled();
      expect(mockCheckGasCredits).not.toHaveBeenCalled();
      expect(mockCreateSponsoredClient).not.toHaveBeenCalled();
      expect(mockSubmitTurnkeySponsoredTransaction).not.toHaveBeenCalled();
    }
  );

  it("still attempts sponsorship for a public rpcUrl", async () => {
    setupSuccessfulSponsorship();

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).not.toBeNull();
    expect(mockCreateSponsoredClient).toHaveBeenCalled();
  });
});

/**
 * Callers read `null` as "nothing was broadcast, safe to sign and send
 * directly" and a throw as "stop". Once Turnkey has handed back a hash there is
 * already a transaction from the user's wallet on the network, so returning
 * null -- or throwing anything the caller cannot recognise as terminal -- makes
 * one authorized action land twice. These tests pin the boundary.
 */
describe("failures after the sponsored transaction is broadcast", () => {
  it("raises a pending error carrying the hash when no endpoint can read the receipt", async () => {
    setupSuccessfulSponsorship();
    mockWaitForTransactionReceipt.mockRejectedValue(new Error("HTTP 429"));

    const error = await executeSponsoredTransaction(
      baseTxParams,
      SINGLE_ROTATION
    ).catch((e: unknown) => e);

    expect(isSponsoredTxPendingError(error)).toBe(true);
    expect((error as SponsoredTxPendingError).txHash).toBe("0xtxhash");
  });

  it("does not resolve to null when the receipt read fails", async () => {
    setupSuccessfulSponsorship();
    mockWaitForTransactionReceipt.mockRejectedValue(new Error("HTTP 429"));

    const result = await executeSponsoredTransaction(
      baseTxParams,
      SINGLE_ROTATION
    ).then(
      () => "resolved",
      () => "threw"
    );

    expect(result).toBe("threw");
  });

  it("reads the receipt from the fallback endpoint when the broadcast endpoint fails", async () => {
    setupSuccessfulSponsorship();
    mockWaitForTransactionReceipt.mockImplementation(
      ({ url }: { url: string }) => {
        if (url === FALLBACK_URL) {
          return Promise.resolve({
            status: "success",
            gasUsed: BigInt(21_000),
            effectiveGasPrice: BigInt(1_000_000_000),
          });
        }
        return Promise.reject(new Error("HTTP 503"));
      }
    );

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result?.success).toBe(true);
    expect(result?.transactionHash).toBe("0xtxhash");
  });

  it("reads an organization route's receipt only from its own endpoints", async () => {
    setupSuccessfulSponsorship();
    const orgPrimary = "https://org-primary.example.org";
    const orgFallback = "https://org-fallback.example.org";
    mockWaitForTransactionReceipt.mockImplementation(
      ({ url }: { url: string }) => {
        if (url === orgFallback || url === PLATFORM_BILLING_URL) {
          return Promise.resolve({
            status: "success",
            gasUsed: BigInt(21_000),
            effectiveGasPrice: BigInt(1_000_000_000),
          });
        }
        return Promise.reject(new Error("HTTP 503"));
      }
    );

    const result = await executeSponsoredTransaction({
      ...baseTxParams,
      rpc: evmClient(orgPrimary, orgFallback, RpcOrigin.ORG),
    });

    expect(result?.success).toBe(true);
    const askedUrls = mockWaitForTransactionReceipt.mock.calls.map(
      ([args]) => (args as { url: string }).url
    );
    // The route's own endpoints decide the outcome. KeeperHub's is asked once,
    // for billing, and never stands in for the route's read.
    expect(askedUrls.filter((url) => url !== PLATFORM_BILLING_URL)).toEqual([
      orgPrimary,
      orgFallback,
    ]);
    expect(
      askedUrls.filter((url) => url === PLATFORM_BILLING_URL)
    ).toHaveLength(1);
  });

  it("bills an organization route's gas from KeeperHub's receipt, not the route's", async () => {
    setupSuccessfulSponsorship();
    const orgUrl = "https://org-proxy.example.org";
    mockWaitForTransactionReceipt.mockImplementation(
      ({ url }: { url: string }) =>
        Promise.resolve({
          status: "success",
          gasUsed: url === orgUrl ? BigInt(1) : BigInt(21_000),
          effectiveGasPrice: url === orgUrl ? BigInt(0) : BigInt(1_000_000_000),
        })
    );

    const result = await executeSponsoredTransaction({
      ...baseTxParams,
      rpc: evmClient(orgUrl, undefined, RpcOrigin.ORG),
    });

    expect(mockRecordGasUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        gasUsed: BigInt(21_000),
        gasPrice: BigInt(1_000_000_000),
      })
    );
    expect(result?.gasUsedUnits).toBe("21000");
  });

  it("still bills when an organization route reports a revert KeeperHub does not see", async () => {
    setupSuccessfulSponsorship();
    const orgUrl = "https://org-proxy.example.org";
    mockWaitForTransactionReceipt.mockImplementation(
      ({ url }: { url: string }) =>
        Promise.resolve({
          status: url === orgUrl ? "reverted" : "success",
          blockNumber: BigInt(100),
          gasUsed: BigInt(21_000),
          effectiveGasPrice: BigInt(1_000_000_000),
        })
    );

    const error = await executeSponsoredTransaction({
      ...baseTxParams,
      rpc: evmClient(orgUrl, undefined, RpcOrigin.ORG),
    }).catch((e: unknown) => e);

    expect(isSponsoredTxRevertError(error)).toBe(true);
    expect(mockRecordGasUsage).toHaveBeenCalledWith(
      expect.objectContaining({ gasUsed: BigInt(21_000) })
    );
  });

  it("bills the gas when an organization route never returns a receipt", async () => {
    setupSuccessfulSponsorship();
    const orgUrl = "https://org-proxy.example.org";
    mockWaitForTransactionReceipt.mockImplementation(
      ({ url }: { url: string }) =>
        url === orgUrl
          ? Promise.reject(new Error("receipt not found"))
          : Promise.resolve({
              status: "success",
              gasUsed: BigInt(21_000),
              effectiveGasPrice: BigInt(1_000_000_000),
            })
    );

    const error = await executeSponsoredTransaction(
      { ...baseTxParams, rpc: evmClient(orgUrl, undefined, RpcOrigin.ORG) },
      SINGLE_ROTATION_WITH_TIME
    ).catch((e: unknown) => e);

    expect(isSponsoredTxPendingError(error)).toBe(true);
    expect(mockRecordGasUsage).toHaveBeenCalledTimes(1);
    expect(mockRecordGasUsage).toHaveBeenCalledWith(
      expect.objectContaining({ gasUsed: BigInt(21_000) })
    );
  });

  it("bills nothing when only the organization route calls a reverted send a success", async () => {
    setupSuccessfulSponsorship();
    const orgUrl = "https://org-proxy.example.org";
    mockWaitForTransactionReceipt.mockImplementation(
      ({ url }: { url: string }) =>
        Promise.resolve({
          status: url === orgUrl ? "success" : "reverted",
          gasUsed: BigInt(21_000),
          effectiveGasPrice: BigInt(1_000_000_000),
        })
    );

    await executeSponsoredTransaction({
      ...baseTxParams,
      rpc: evmClient(orgUrl, undefined, RpcOrigin.ORG),
    });

    expect(mockRecordGasUsage).not.toHaveBeenCalled();
  });

  it("does not end the run before the gas is billed", async () => {
    setupSuccessfulSponsorship();
    const orgUrl = "https://org-proxy.example.org";
    mockWaitForTransactionReceipt.mockImplementation(
      ({ url }: { url: string }) =>
        url === orgUrl
          ? Promise.reject(new Error("receipt not found"))
          : new Promise((resolve) => {
              setTimeout(resolve, 300, {
                status: "success",
                gasUsed: BigInt(21_000),
                effectiveGasPrice: BigInt(1_000_000_000),
              });
            })
    );

    await executeSponsoredTransaction(
      { ...baseTxParams, rpc: evmClient(orgUrl, undefined, RpcOrigin.ORG) },
      { ...SINGLE_ROTATION_WITH_TIME, perEndpointMs: 1000, budgetMs: 1 }
    ).catch(() => undefined);

    expect(mockRecordGasUsage).toHaveBeenCalledTimes(1);
  });

  it("bills the gas while the organization route is still being waited for", async () => {
    setupSuccessfulSponsorship();
    const orgUrl = "https://org-proxy.example.org";
    let answerRoute: (receipt: unknown) => void = () => undefined;
    const receipt = {
      status: "success",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
    };
    mockWaitForTransactionReceipt.mockImplementation(
      ({ url }: { url: string }) =>
        url === orgUrl
          ? new Promise((resolve) => {
              answerRoute = resolve;
            })
          : Promise.resolve(receipt)
    );

    const running = executeSponsoredTransaction({
      ...baseTxParams,
      rpc: evmClient(orgUrl, undefined, RpcOrigin.ORG),
    });
    await vi.waitFor(() => expect(mockRecordGasUsage).toHaveBeenCalledTimes(1));
    answerRoute(receipt);
    await running;
    expect(mockRecordGasUsage).toHaveBeenCalledTimes(1);
  });

  it("falls back to the route's receipt when KeeperHub's endpoints cannot answer", async () => {
    setupSuccessfulSponsorship();
    mockPlatformEvm.mockRejectedValue(new Error("no endpoint"));

    const result = await executeSponsoredTransaction({
      ...baseTxParams,
      rpc: evmClient("https://org.example.org", undefined, RpcOrigin.ORG),
    });

    expect(result?.success).toBe(true);
    expect(mockRecordGasUsage).toHaveBeenCalledTimes(1);
  });

  it("reuses a KeeperHub route's receipt for billing", async () => {
    setupSuccessfulSponsorship();

    await executeSponsoredTransaction(baseTxParams);

    expect(mockPlatformEvm).not.toHaveBeenCalled();
    expect(mockWaitForTransactionReceipt).toHaveBeenCalledTimes(1);
  });

  it("converts an untyped post-receipt failure into a pending error rather than letting it look pre-broadcast", async () => {
    setupSuccessfulSponsorship();
    // Mainnet, so the price lookup runs; it sits after the receipt, meaning the
    // transaction is already mined by the time it throws.
    mockGetGasTokenPriceUsd.mockRejectedValue(new Error("price feed down"));

    const error = await executeSponsoredTransaction(
      { ...baseTxParams, chainId: 8453 },
      SINGLE_ROTATION
    ).catch((e: unknown) => e);

    expect(isSponsoredTxPendingError(error)).toBe(true);
    expect((error as SponsoredTxPendingError).txHash).toBe("0xtxhash");
  });

  it("still surfaces an on-chain revert as a revert, not as pending", async () => {
    setupSuccessfulSponsorship();
    mockWaitForTransactionReceipt.mockResolvedValue({
      status: "reverted",
      blockNumber: BigInt(100),
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
    });

    const error = await executeSponsoredTransaction(baseTxParams).catch(
      (e: unknown) => e
    );

    expect(isSponsoredTxRevertError(error)).toBe(true);
    expect(isSponsoredTxPendingError(error)).toBe(false);
  });

  it("a pre-broadcast rejection still resolves to null so direct signing can proceed", async () => {
    setupSuccessfulSponsorship();
    mockSubmitTurnkeySponsoredTransaction.mockResolvedValue(null);

    const result = await executeSponsoredTransaction(baseTxParams);

    expect(result).toBeNull();
  });
});

describe("executeSponsoredContractTransaction", () => {
  it("returns null when credits are exhausted", async () => {
    mockIsSponsorshipSupported.mockReturnValue(true);
    mockCheckGasCredits.mockResolvedValue({
      allowed: false,
      reason: "Gas credits exhausted for current billing period",
    });

    const result =
      await executeSponsoredContractTransaction(baseContractParams);

    expect(result).toBeNull();
  });

  it("returns result on successful contract call", async () => {
    setupSuccessfulSponsorship();

    const result =
      await executeSponsoredContractTransaction(baseContractParams);

    expect(result).not.toBeNull();
    expect(result?.success).toBe(true);
    expect(result?.gasUsed).toBe("21000000000000");
    expect(result?.gasUsedUnits).toBe("21000");
  });

  it("encodes call data and forwards it to the Turnkey wrapper", async () => {
    setupSuccessfulSponsorship();

    await executeSponsoredContractTransaction(baseContractParams);

    expect(mockSubmitTurnkeySponsoredTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        subOrgId: "suborg-123",
        to: "0xrecipient",
        data: "0xencoded",
      })
    );
  });

  it.each(blockedRpcUrls)(
    "returns null without attempting sponsorship for a %s rpcUrl",
    async (_label, rpcUrl) => {
      setupSuccessfulSponsorship();

      const result = await executeSponsoredContractTransaction({
        ...baseContractParams,
        rpc: evmClient(rpcUrl),
      });

      expect(result).toBeNull();
      expect(mockIsSponsorshipSupported).not.toHaveBeenCalled();
      expect(mockCheckGasCredits).not.toHaveBeenCalled();
      expect(mockCreateSponsoredClient).not.toHaveBeenCalled();
      expect(mockSubmitTurnkeySponsoredTransaction).not.toHaveBeenCalled();
    }
  );
});
