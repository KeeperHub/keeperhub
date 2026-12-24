import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mockOrgHalt = vi.hoisted(() => vi.fn());
const sponsorship = vi.hoisted(() => ({
  on: false,
  send: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/execute/org-halt-gate", () => ({
  orgHaltRefusal: (...args: unknown[]) => Promise.resolve(mockOrgHalt(...args)),
}));

// supported_tokens rows the stablecoin ceiling reads, set per test.
const registry = vi.hoisted(() => ({
  tokenRows: [] as Array<{
    tokenAddress: string;
    decimals: number;
    symbol: string;
    isStablecoin: boolean;
  }>,
}));

vi.mock("@/lib/workflow/executor/step-handler", async () =>
  (await import("../mocks/step-mocks")).stepHandlerPassthrough()
);

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    VALIDATION: "validation",
    TRANSACTION: "transaction",
  },
  logUserError: vi.fn(),
  logSecurityEvent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        // The stablecoin ceiling awaits where() directly (it reads the chain's
        // whole token list); other lookups end in limit().
        where: () =>
          Object.assign(Promise.resolve(registry.tokenRows), {
            limit: () => Promise.resolve([]),
          }),
      }),
    }),
    query: {
      explorerConfigs: {
        findFirst: () =>
          Promise.resolve({ chainId: 1, baseUrl: "https://etherscan.io" }),
      },
    },
  },
}));

vi.mock("@/lib/db/schema", () => ({
  workflowExecutions: { id: "id", userId: "userId", workflowId: "workflowId" },
  explorerConfigs: { id: "id", chainId: "chainId" },
  supportedTokens: {
    id: "id",
    chainId: "chainId",
    tokenAddress: "tokenAddress",
    decimals: "decimals",
    symbol: "symbol",
    isStablecoin: "isStablecoin",
  },
}));

vi.mock("drizzle-orm", () => ({
  eq: () => ({}),
  and: () => ({}),
  inArray: () => ({}),
}));

vi.mock("@/lib/utils", async () =>
  (await import("../mocks/step-mocks")).utilsGetErrorMessage()
);

vi.mock("@/lib/utils/id", () => ({
  generateId: vi.fn().mockReturnValue("test-unique-id"),
}));

vi.mock("@/lib/rpc/network-utils", () => ({
  getChainIdFromNetwork: vi.fn().mockReturnValue(1),
}));

const mockExecuteWithFailover = vi.fn();
vi.mock("@/lib/rpc/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/engine")>()),
  rpc: {
    evm: vi.fn().mockImplementation(() =>
      Promise.resolve({
        manager: {
          hasPrivateRelayPrimary: () => false,
          resolveActiveRpcUrl: vi
            .fn()
            .mockResolvedValue("https://rpc.example.com"),
          executeWithFailover: mockExecuteWithFailover,
        },
        route: {
          chain: { chainId: 1, name: "Ethereum" },
          primary: { role: "primary" },
          ownRpcOnly: false,
        },
      })
    ),
    solana: vi.fn(),
    route: vi.fn(),
  },
}));

vi.mock("@/lib/explorer", () => ({
  getTransactionUrl: vi
    .fn()
    .mockReturnValue("https://etherscan.io/tx/0xtxhash"),
  getAddressUrl: vi.fn().mockReturnValue("https://etherscan.io/address/0xabc"),
}));

const mockExecuteContractCall = vi.fn();
const mockGetTransactionUrl = vi.fn();
vi.mock("@/lib/web3/chain-adapter", () => ({
  getChainAdapter: () => ({
    executeContractCall: (...args: unknown[]) =>
      mockExecuteContractCall(...args),
    getTransactionUrl: (...args: unknown[]) => mockGetTransactionUrl(...args),
  }),
}));

vi.mock("@/lib/web3/resolve-org-context", () => ({
  resolveOrganizationContext: vi.fn().mockResolvedValue({
    success: true,
    organizationId: "org-1",
  }),
}));

vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: vi.fn().mockResolvedValue("0xWalletAddress"),
  initializeWalletSigner: vi.fn().mockResolvedValue({
    getAddress: () => Promise.resolve("0xWalletAddress"),
    provider: {},
  }),
}));

vi.mock("@/lib/web3/gas-defaults", () => ({
  resolveGasLimitOverrides: () => ({
    multiplierOverride: undefined,
    gasLimitOverride: undefined,
  }),
}));

vi.mock("@/lib/web3/decode-revert-error", () => ({
  classifyRevert: vi.fn().mockReturnValue({ kind: "unknown" }),
  formatContractError: vi.fn().mockReturnValue("contract error"),
}));

vi.mock("@/lib/web3/turnkey-sponsorship-config", () => ({
  isSponsorshipSupported: () => sponsorship.on,
}));

vi.mock("@/lib/web3/sponsorship-feature-flag", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/web3/sponsorship-feature-flag")
  >()),
  isGasSponsorshipEnabled: () => sponsorship.on,
}));

vi.mock("@/lib/web3/turnkey-revert", () => ({
  isSponsoredTxRevertError: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/web3/sponsored-transaction-manager", () => ({
  executeSponsoredContractTransaction: (...args: unknown[]) =>
    sponsorship.send(...args),
}));

vi.mock("@/lib/safe/signer-resolver", () => ({
  SIGNER_MODE: { EOA: "eoa", SAFE: "safe", SAFE_ROLE: "safe-role" },
  resolveSignerMode: vi
    .fn()
    .mockResolvedValue({ kind: "eoa", ownerAddress: "0xWalletAddress" }),
  resolveSignerForNode: vi
    .fn()
    .mockResolvedValue({ kind: "eoa", ownerAddress: "0xWalletAddress" }),
}));

vi.mock("@/lib/safe/execute-as-safe", () => ({
  executeContractCallAsSafe: vi.fn(),
  executeNativeTransferAsSafe: vi.fn(),
}));

const walletLock = vi.hoisted(() => ({ held: false }));
vi.mock("@/lib/web3/transaction-manager", () => ({
  withNonceSession: async (
    _ctx: unknown,
    _wallet: unknown,
    fn: (session: unknown) => unknown
  ) => {
    walletLock.held = true;
    try {
      return await fn({ id: "mock-session" });
    } finally {
      walletLock.held = false;
    }
  },
}));

const mockTraceExecutedCall = vi.fn();
vi.mock("@/lib/web3/trace-executed-call", () => ({
  traceExecutedCall: (...args: unknown[]) => mockTraceExecutedCall(...args),
}));

vi.mock("ethers", async () => {
  const actual = await vi.importActual<typeof import("ethers")>("ethers");
  return {
    ...actual,
    ethers: {
      ...actual.ethers,
      Contract: class MockContract {
        decimals = vi.fn().mockResolvedValue(BigInt(18));
        symbol = vi.fn().mockResolvedValue("USDC");
        // 100 tokens with 18 decimals - enough to cover the test transfer of 10
        balanceOf = vi.fn().mockResolvedValue(BigInt("100000000000000000000"));
        interface = {};
        transfer = Object.assign(vi.fn(), {
          staticCall: vi.fn().mockResolvedValue(true),
          estimateGas: vi.fn().mockResolvedValue(BigInt(46_000)),
        });
      },
    },
  };
});

vi.mock("@/lib/contracts/abis/erc20.json", () => ({
  default: [
    { name: "transfer", type: "function", inputs: [], outputs: [] },
    { name: "decimals", type: "function", inputs: [], outputs: [] },
    { name: "symbol", type: "function", inputs: [], outputs: [] },
  ],
}));

import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { RpcUserEndpointError } from "@/lib/rpc/providers";
import type { TransferTokenCoreInput } from "@/plugins/web3/steps/transfer-token-core";
import { transferTokenCore } from "@/plugins/web3/steps/transfer-token-core";

const VALID_TOKEN = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const VALID_RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

const MOCK_EXECUTED_CALL = {
  contractAddress: VALID_TOKEN.toLowerCase(),
  from: "0x00000000000000000000000000000000000000d1",
  functionName: "transfer",
  functionSignature: "transfer(address,uint256)",
  args: { to: VALID_RECIPIENT.toLowerCase(), amount: "10000000" },
  sponsored: false,
  topLevelTo: VALID_TOKEN.toLowerCase(),
  reverted: false,
};

function makeInput(
  overrides: Partial<TransferTokenCoreInput> = {}
): TransferTokenCoreInput {
  return {
    network: "ethereum",
    tokenConfig: VALID_TOKEN,
    recipientAddress: VALID_RECIPIENT,
    amount: "10",
    _context: { organizationId: "org-1" },
    ...overrides,
  };
}

function setupMocks(): void {
  mockExecuteContractCall.mockResolvedValue({
    hash: "0xtxhash",
    gasUsed: BigInt(45_000),
    effectiveGasPrice: BigInt(25_000_000_000),
  });
  mockGetTransactionUrl.mockResolvedValue("https://etherscan.io/tx/0xtxhash");
  mockTraceExecutedCall.mockResolvedValue(undefined);
  // executeWithFailover must invoke the callback so the balanceOf/decimals/symbol
  // calls inside transfer-token-core actually run (returning from the MockContract).
  mockExecuteWithFailover.mockImplementation(
    (fn: (provider: unknown) => unknown) => fn({})
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  registry.tokenRows = [];
  sponsorship.on = false;
  setupMocks();
});

describe("transfer-token-core - stablecoin ceiling", () => {
  it("refuses an over-cap stablecoin transfer before touching the chain", async () => {
    // A token transfer carries no native value, so the daily value cap reserves
    // 0 for it and cannot see this at all.
    registry.tokenRows = [
      {
        tokenAddress: VALID_TOKEN.toLowerCase(),
        decimals: 18,
        symbol: "USDC",
        isStablecoin: true,
      },
    ];

    const result = await transferTokenCore(makeInput({ amount: "5000" }));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("per-transaction limit");
    }
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("sends nothing while the organization is halted", async () => {
    registry.tokenRows = [];
    mockExecuteContractCall.mockClear();
    mockOrgHalt.mockReturnValueOnce({
      success: false,
      error: "halted",
      errorClass: "user",
      broadcastAttempted: false,
    });
    const result = await transferTokenCore(makeInput());
    expect(result).toMatchObject({
      success: false,
      error: "halted",
      broadcastAttempted: false,
    });
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("a sponsored send stops at the halt too", async () => {
    registry.tokenRows = [];
    sponsorship.on = true;
    sponsorship.send.mockClear();
    try {
      await transferTokenCore(makeInput());
      expect(sponsorship.send).toHaveBeenCalledTimes(1);
      sponsorship.send.mockClear();
      mockOrgHalt.mockReturnValueOnce({
        success: false,
        error: "halted",
        errorClass: "user",
        broadcastAttempted: false,
      });
      const result = await transferTokenCore(makeInput());
      expect(result).toMatchObject({ success: false, error: "halted" });
      expect(sponsorship.send).not.toHaveBeenCalled();
    } finally {
      sponsorship.on = false;
    }
  });

  it("allows an under-cap stablecoin transfer", async () => {
    registry.tokenRows = [
      {
        tokenAddress: VALID_TOKEN.toLowerCase(),
        decimals: 18,
        symbol: "USDC",
        isStablecoin: true,
      },
    ];

    const result = await transferTokenCore(makeInput({ amount: "10" }));

    expect(result.success).toBe(true);
  });

  // The registry says 6 decimals; the endpoint (MockContract) answers 18.
  describe("when the endpoint overstates the decimals", () => {
    beforeEach(() => {
      registry.tokenRows = [
        {
          tokenAddress: VALID_TOKEN.toLowerCase(),
          decimals: 6,
          symbol: "USDC",
          isStablecoin: true,
        },
      ];
    });

    it("refuses a direct send of the inflated amount", async () => {
      const result = await transferTokenCore(makeInput({ amount: "10" }));

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining("per-transaction limit"),
        errorClass: ExecutionErrorType.USER,
      });
      expect(mockExecuteContractCall).not.toHaveBeenCalled();
    });

    it("refuses a sponsored send of the inflated amount", async () => {
      sponsorship.on = true;

      const result = await transferTokenCore(makeInput({ amount: "10" }));

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining("per-transaction limit"),
      });
      expect(sponsorship.send).not.toHaveBeenCalled();
      expect(mockExecuteContractCall).not.toHaveBeenCalled();
    });
  });
});

describe("transfer-token-core - executedCall on direct send", () => {
  it("attaches executedCall when trace succeeds", async () => {
    mockTraceExecutedCall.mockResolvedValue(MOCK_EXECUTED_CALL);

    const result = await transferTokenCore(makeInput());

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.executedCall).toEqual(MOCK_EXECUTED_CALL);
    }
  });

  it("runs the call trace after the wallet lock is released", async () => {
    let lockHeldDuringTrace: boolean | undefined;
    mockTraceExecutedCall.mockImplementation(() => {
      lockHeldDuringTrace = walletLock.held;
      return Promise.resolve(MOCK_EXECUTED_CALL);
    });

    const result = await transferTokenCore(makeInput());

    expect(lockHeldDuringTrace).toBe(false);
    expect(result).toMatchObject({
      success: true,
      transactionHash: "0xtxhash",
      executedCall: MOCK_EXECUTED_CALL,
    });
  });

  it("omits executedCall when trace returns undefined (graceful degradation)", async () => {
    mockTraceExecutedCall.mockResolvedValue(undefined);

    const result = await transferTokenCore(makeInput());

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.executedCall).toBeUndefined();
    }
  });

  it("calls traceExecutedCall with correct target and functionName", async () => {
    await transferTokenCore(makeInput());

    expect(mockTraceExecutedCall).toHaveBeenCalledWith(
      expect.objectContaining({ executeWithFailover: expect.any(Function) }),
      "0xtxhash",
      expect.objectContaining({
        target: VALID_TOKEN,
        functionName: "transfer",
      })
    );
  });
});

describe("transfer-token-core - Send as", () => {
  it("selects the relay from sendMode alone", async () => {
    const { rpc } = await import("@/lib/rpc/engine");
    vi.mocked(rpc.evm).mockClear();
    await transferTokenCore(makeInput({ sendMode: "private-relay" }));
    expect(vi.mocked(rpc.evm).mock.calls[0]?.[2]).toMatchObject({
      privateMempool: { strict: true },
    });
  });

  it("asks for the relay only where there is one for an old non-boolean flag", async () => {
    const { rpc } = await import("@/lib/rpc/engine");
    vi.mocked(rpc.evm).mockClear();
    await transferTokenCore(
      makeInput({ usePrivateMempool: 1 as unknown as boolean })
    );
    expect(vi.mocked(rpc.evm).mock.calls[0]?.[2]).toMatchObject({
      privateMempool: { strict: true },
    });
  });

  it("refuses an unknown sendMode as a user error before any RPC", async () => {
    const { rpc } = await import("@/lib/rpc/engine");
    vi.mocked(rpc.evm).mockClear();
    const result = await transferTokenCore(
      makeInput({ sendMode: "private_relay" })
    );
    expect(result).toMatchObject({ success: false, errorClass: "user" });
    expect(vi.mocked(rpc.evm)).not.toHaveBeenCalled();
  });

  it("fails as a user error when the chain has no relay", async () => {
    const { rpc } = await import("@/lib/rpc/engine");
    const { PrivateRelayUnavailableError } = await import(
      "@/lib/rpc/providers/transport-error"
    );
    vi.mocked(rpc.evm).mockRejectedValueOnce(
      new PrivateRelayUnavailableError("no relay")
    );
    const result = await transferTokenCore(
      makeInput({ sendMode: "private-relay" })
    );
    expect(result).toMatchObject({
      success: false,
      error: "no relay",
      errorClass: "user",
    });
  });
});

describe("transfer-token-core - a redirecting RPC", () => {
  const USER_REDIRECT =
    "Your RPC endpoint for Ethereum answered with a redirect, which is not followed; set it to the final https:// address";

  it("keeps the organization's own endpoint the user's fault through the metadata read", async () => {
    mockExecuteWithFailover.mockRejectedValue(
      new RpcUserEndpointError(USER_REDIRECT)
    );
    const result = await transferTokenCore(makeInput());
    expect(result).toMatchObject({
      success: false,
      error: `Failed to read token metadata or balance: ${USER_REDIRECT}`,
      errorClass: ExecutionErrorType.USER,
    });
  });

  it("leaves a platform URL's redirect without a class", async () => {
    mockExecuteWithFailover.mockRejectedValue(
      new Error("RPC failed on both endpoints: redirect")
    );
    const result = await transferTokenCore(makeInput());
    expect(result).toMatchObject({
      success: false,
      error:
        "Failed to read token metadata or balance: RPC failed on both endpoints: redirect",
    });
    expect((result as { errorClass?: unknown }).errorClass).toBeUndefined();
  });
});

describe("transfer-token-core - validation", () => {
  it.each([VALID_TOKEN.slice(2), ethers.getIcapAddress(VALID_TOKEN)])(
    "applies the stablecoin limit to a token written as %s",
    async (tokenAddress) => {
      registry.tokenRows = [
        {
          tokenAddress: VALID_TOKEN.toLowerCase(),
          decimals: 6,
          symbol: "USDC",
          isStablecoin: true,
        },
      ];
      const result = await transferTokenCore(
        makeInput({ tokenConfig: undefined, tokenAddress, amount: "5000" })
      );
      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).toContain("per-transaction limit");
    }
  );

  it("fails when token address is invalid", async () => {
    const result = await transferTokenCore(
      makeInput({ tokenConfig: "not-an-address" })
    );
    expect(result.success).toBe(false);
  });

  it("fails when recipient address is invalid", async () => {
    const result = await transferTokenCore(
      makeInput({ recipientAddress: "invalid" })
    );
    expect(result.success).toBe(false);
  });

  it("fails when amount is empty", async () => {
    const result = await transferTokenCore(makeInput({ amount: "" }));
    expect(result.success).toBe(false);
  });
});
