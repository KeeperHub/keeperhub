import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/org-wallets/run-wallet", async () =>
  (await import("../mocks/step-mocks")).primaryRunWallet()
);
vi.mock("@/lib/org-wallets/fallback", async () =>
  (await import("../mocks/step-mocks")).noWalletFallback()
);

vi.mock("@/lib/workflow/executor/step-handler", async () =>
  (await import("../mocks/step-mocks")).stepHandlerPassthrough()
);

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    VALIDATION: "validation",
    TRANSACTION: "transaction",
  },
  logUserError: vi.fn(),
  // Emitted by the stablecoin ceiling when it refuses an approval.
  logSecurityEvent: vi.fn(),
}));

// supported_tokens rows the stablecoin ceiling reads. Empty by default, so
// the existing cases run against a token the ceiling does not recognise.
const tokenRegistry = vi.hoisted(() => ({ rows: [] as unknown[] }));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        // Two shapes share this stub: most lookups end in .limit(), while
        // loadStablecoin in stablecoin-cap.ts awaits .where() directly because
        // it reads the chain's whole token list and matches in JS. A promise
        // that also carries .limit satisfies both.
        where: () => {
          const pending = Promise.resolve(tokenRegistry.rows) as Promise<
            unknown[]
          > & {
            limit: () => Promise<unknown[]>;
          };
          pending.limit = () => Promise.resolve([]);
          return pending;
        },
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
  workflowExecutions: {
    id: "id",
    userId: "userId",
    workflowId: "workflowId",
  },
  explorerConfigs: { id: "id", chainId: "chainId" },
  // decimals/symbol/isStablecoin are read by loadStablecoin: this step calls
  // ERC-20 approve directly, so the stablecoin ceiling is applied here rather
  // than in writeContractCore.
  supportedTokens: {
    id: "id",
    chainId: "chainId",
    tokenAddress: "tokenAddress",
    decimals: "decimals",
    symbol: "symbol",
    isStablecoin: "is_stablecoin",
  },
}));

vi.mock("drizzle-orm", () => ({
  eq: () => ({}),
  and: () => ({}),
  inArray: () => ({}),
}));

// Mock RPC resolution
const mockGetChainIdFromNetwork = vi.fn();
const mockRpcEvm = vi.fn();

vi.mock("@/lib/rpc/network-utils", () => ({
  getChainIdFromNetwork: (...args: unknown[]) =>
    mockGetChainIdFromNetwork(...args),
}));

vi.mock("@/lib/rpc/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/engine")>()),
  rpc: {
    evm: (...args: unknown[]) => mockRpcEvm(...args),
    solana: vi.fn(),
    route: vi.fn(),
  },
}));

// Mock explorer
vi.mock("@/lib/explorer", () => ({
  getTransactionUrl: () => "https://etherscan.io/tx/0xabc",
  getAddressUrl: () => "https://etherscan.io/address/0xabc",
}));

// Mock chain adapter
const mockExecuteContractCall = vi.fn();
const mockGetTransactionUrl = vi.fn();
vi.mock("@/lib/web3/chain-adapter", () => ({
  getChainAdapter: () => ({
    executeContractCall: (...args: unknown[]) =>
      mockExecuteContractCall(...args),
    getTransactionUrl: (...args: unknown[]) => mockGetTransactionUrl(...args),
  }),
}));

// Mock organization context
const mockResolveOrgContext = vi.fn();
vi.mock("@/lib/web3/resolve-org-context", () => ({
  resolveOrganizationContext: (...args: unknown[]) =>
    mockResolveOrgContext(...args),
}));

// Mock wallet helpers
const mockGetWalletAddress = vi.fn();
const mockInitializeSigner = vi.fn();
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: vi.fn((...args: unknown[]) =>
    mockGetWalletAddress(...args)
  ),
  initializeWalletSigner: (...args: unknown[]) => mockInitializeSigner(...args),
}));

const mockGetGasConfig = vi.fn();
vi.mock("@/lib/web3/gas-strategy", () => ({
  getGasStrategy: () => ({
    getGasConfig: mockGetGasConfig,
  }),
}));

const mockGetNextNonce = vi.fn();
const mockRecordTransaction = vi.fn();
const mockConfirmTransaction = vi.fn();
vi.mock("@/lib/web3/nonce-manager", () => ({
  getNonceManager: () => ({
    getNextNonce: mockGetNextNonce,
    recordTransaction: mockRecordTransaction,
    confirmTransaction: mockConfirmTransaction,
  }),
}));

const walletLock = vi.hoisted(() => ({
  held: false,
  // [txContext, walletAddress] of each nonce session opened.
  opened: [] as [unknown, unknown][],
}));
vi.mock("@/lib/web3/transaction-manager", () => ({
  withNonceSession: async (
    ctx: unknown,
    wallet: unknown,
    fn: (session: unknown) => unknown
  ) => {
    walletLock.opened.push([ctx, wallet]);
    walletLock.held = true;
    try {
      return await fn({ id: "mock-session" });
    } finally {
      walletLock.held = false;
    }
  },
  submitContractCallAndConfirm: async (
    contract: Record<
      string,
      (...a: unknown[]) => Promise<{
        hash: string;
        wait: () => Promise<{
          hash: string;
          gasUsed: bigint;
          gasPrice: bigint;
        }>;
      }>
    >,
    method: string,
    args: unknown[],
    overrides: Record<string, unknown>,
    _signer: unknown,
    _options: unknown
  ) => {
    const tx = await contract[method](...args, overrides);
    const receipt = await tx.wait();
    return {
      txHash: receipt.hash,
      receipt,
      gasCostWei: (receipt.gasUsed * receipt.gasPrice).toString(),
      transactionLink: `https://etherscan.io/tx/${receipt.hash}`,
    };
  },
}));

// Mock sponsorship (disabled by default so tests exercise the direct signing path)
const sponsorship = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/web3/turnkey-sponsorship-config", () => ({
  isSponsorshipSupported: () => sponsorship.on,
}));
vi.mock("@/lib/web3/sponsorship-feature-flag", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/web3/sponsorship-feature-flag")
  >()),
  isGasSponsorshipEnabled: () => sponsorship.on,
}));

const mockRefuseSponsoredSpend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/org-wallets/preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-wallets/preflight")>()),
  refuseSponsoredSpend: (...args: unknown[]) =>
    mockRefuseSponsoredSpend(...args),
}));

vi.mock("@/lib/safe/signer-resolver", () => ({
  SIGNER_MODE: { EOA: "eoa", SAFE: "safe", SAFE_ROLE: "safe-role" },
  resolveSignerMode: vi.fn().mockResolvedValue({
    kind: "eoa",
    ownerAddress: "0xwalletaddress",
  }),
  resolveSignerForNode: vi.fn().mockResolvedValue({
    kind: "eoa",
    ownerAddress: "0xwalletaddress",
  }),
}));

vi.mock("@/lib/safe/execute-as-safe", () => ({
  executeContractCallAsSafe: vi.fn(),
  executeNativeTransferAsSafe: vi.fn(),
}));

vi.mock("@/lib/web3/sponsored-transaction-manager", () => ({
  executeSponsoredContractTransaction: vi.fn().mockResolvedValue(null),
}));

const mockTraceExecutedCall = vi.fn();
vi.mock("@/lib/web3/trace-executed-call", () => ({
  traceExecutedCall: (...args: unknown[]) => mockTraceExecutedCall(...args),
}));

// Mock ethers
const mockDecimals = vi.fn();
const mockSymbol = vi.fn();
const mockApproveEstimateGas = vi.fn();
const mockApprove = vi.fn();

vi.mock("ethers", async () => {
  const actual = await vi.importActual<typeof import("ethers")>("ethers");
  return {
    ...actual,
    ethers: {
      ...actual.ethers,
      Contract: class MockContract {
        decimals = mockDecimals;
        symbol = mockSymbol;
        approve = Object.assign(mockApprove, {
          staticCall: vi.fn().mockResolvedValue(true),
          estimateGas: mockApproveEstimateGas,
        });
      },
    },
  };
});

vi.mock("@/lib/contracts/abis/erc20.json", () => ({
  default: [
    {
      name: "approve",
      type: "function",
      inputs: [
        { name: "spender", type: "address" },
        { name: "amount", type: "uint256" },
      ],
      outputs: [],
    },
    { name: "decimals", type: "function", inputs: [], outputs: [] },
    { name: "symbol", type: "function", inputs: [], outputs: [] },
  ],
}));

import { ethers } from "ethers";
import ERC20_ABI from "@/lib/contracts/abis/erc20.json";
// Must import AFTER all mocks
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { WALLET_SOURCE } from "@/lib/org-wallets/constants";
import { RpcUserEndpointError } from "@/lib/rpc/providers";
import { executeSponsoredContractTransaction } from "@/lib/web3/sponsored-transaction-manager";
import type { ApproveTokenCoreInput } from "@/plugins/web3/steps/approve-token-core";
import { approveTokenCore } from "@/plugins/web3/steps/approve-token-core";
import { walletForSpendSpy } from "../mocks/step-mocks";

const VALID_TOKEN = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
const TEST_ROUTE = {
  chain: { chainId: 1, name: "Ethereum" },
  primary: { role: "primary" },
  ownRpcOnly: false,
};
const USER_REDIRECT =
  "Your RPC endpoint for Ethereum answered with a redirect, which is not followed; set it to the final https:// address";
const VALID_SPENDER = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
// Deliberately not a protocol contract: the allowlist admits over-cap
// approvals to routers this repo already directs value at, and VALID_SPENDER
// above is one of them, so it cannot exercise the refusal.
const UNKNOWN_SPENDER = "0x000000000000000000000000000000000000dEaD";

function makeInput(
  overrides: Partial<ApproveTokenCoreInput>
): ApproveTokenCoreInput {
  return {
    network: "ethereum",
    tokenConfig: VALID_TOKEN,
    spenderAddress: VALID_SPENDER,
    amount: "100",
    _context: { organizationId: "org-1" },
    ...overrides,
  };
}

function setupMocks(): void {
  mockGetChainIdFromNetwork.mockReturnValue(1);
  mockRpcEvm.mockResolvedValue({
    manager: {
      hasPrivateRelayPrimary: () => false,
      resolveActiveRpcUrl: () => Promise.resolve("https://rpc.example.com"),
      executeWithFailover: (fn: (p: unknown) => unknown) => fn({} as any),
    },
    route: {
      chain: { chainId: 1, name: "Ethereum" },
      primary: { role: "primary" },
      ownRpcOnly: false,
    },
  });
  mockResolveOrgContext.mockResolvedValue({
    success: true,
    organizationId: "org-1",
  });
  mockGetWalletAddress.mockResolvedValue("0xWalletAddress");
  mockInitializeSigner.mockResolvedValue({
    getAddress: () => Promise.resolve("0xWalletAddress"),
    provider: {},
  });
  mockDecimals.mockResolvedValue(BigInt(18));
  mockSymbol.mockResolvedValue("DAI");
  mockApproveEstimateGas.mockResolvedValue(BigInt(46_000));
  mockGetGasConfig.mockResolvedValue({
    gasLimit: BigInt(60_000),
    maxFeePerGas: BigInt(30_000_000_000),
    maxPriorityFeePerGas: BigInt(1_500_000_000),
  });
  mockGetNextNonce.mockReturnValue(5);
  mockRecordTransaction.mockResolvedValue(undefined);
  mockConfirmTransaction.mockResolvedValue(undefined);
  mockApprove.mockResolvedValue({
    hash: "0xtxhash",
    wait: () =>
      Promise.resolve({
        hash: "0xtxhash",
        gasUsed: BigInt(45_000),
        gasPrice: BigInt(25_000_000_000),
      }),
  });
  mockExecuteContractCall.mockResolvedValue({
    hash: "0xtxhash",
    gasUsed: BigInt(45_000),
    effectiveGasPrice: BigInt(25_000_000_000),
  });
  mockGetTransactionUrl.mockResolvedValue("https://etherscan.io/tx/0xtxhash");
}

const MOCK_EXECUTED_CALL = {
  contractAddress: "0x6b175474e89094c44da98b954eedeac495271d0f",
  from: "0x00000000000000000000000000000000000000d1",
  functionName: "approve",
  functionSignature: "approve(address,uint256)",
  args: {
    spender: "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45",
    amount: "100000000000000000000",
  },
  sponsored: false,
  topLevelTo: "0x6b175474e89094c44da98b954eedeac495271d0f",
  reverted: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockTraceExecutedCall.mockResolvedValue(undefined);
});

describe("approve-token - validation", () => {
  it("fails when token address is invalid", async () => {
    setupMocks();
    const result = await approveTokenCore(
      makeInput({ tokenConfig: "not-an-address" })
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("No token selected");
    }
  });

  it("fails when spender address is invalid", async () => {
    setupMocks();
    const result = await approveTokenCore(
      makeInput({ spenderAddress: "invalid" })
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Invalid spender address");
    }
  });

  it("fails when amount is empty", async () => {
    setupMocks();
    const result = await approveTokenCore(makeInput({ amount: "" }));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Amount is required");
    }
  });

  it("fails when context is missing", async () => {
    setupMocks();
    const result = await approveTokenCore(makeInput({ _context: undefined }));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Execution ID or organization ID");
    }
  });
});

describe("approve-token - Send as", () => {
  it("selects the relay from sendMode alone", async () => {
    setupMocks();
    await approveTokenCore(
      makeInput({ amount: "100", sendMode: "private-relay" })
    );
    expect(mockRpcEvm.mock.calls[0]?.[2]).toMatchObject({
      privateMempool: { strict: true },
    });
  });

  it("asks for the relay only where there is one for an old non-boolean flag", async () => {
    setupMocks();
    const result = await approveTokenCore(
      makeInput({
        amount: "100",
        usePrivateMempool: "yes" as unknown as boolean,
      })
    );
    expect(mockRpcEvm.mock.calls[0]?.[2]).toMatchObject({
      privateMempool: { strict: true },
    });
    // The route has no relay, and the old flag goes on publicly rather than failing.
    expect(JSON.stringify(result)).not.toContain("has no private relay");
  });

  it("refuses an unknown sendMode as a user error before any RPC", async () => {
    setupMocks();
    mockRpcEvm.mockClear();
    const result = await approveTokenCore(
      makeInput({ amount: "100", sendMode: " private-relay" })
    );
    expect(result).toMatchObject({ success: false, errorClass: "user" });
    expect(mockRpcEvm).not.toHaveBeenCalled();
  });

  it("fails as a user error when the chain has no relay", async () => {
    setupMocks();
    const { PrivateRelayUnavailableError } = await import(
      "@/lib/rpc/providers/transport-error"
    );
    mockRpcEvm.mockRejectedValueOnce(
      new PrivateRelayUnavailableError("no relay")
    );
    const result = await approveTokenCore(
      makeInput({ amount: "100", sendMode: "private-relay" })
    );
    expect(result).toMatchObject({
      success: false,
      error: "no relay",
      errorClass: "user",
    });
  });
});

describe("approve-token - successful approval", () => {
  it("approves a specific amount", async () => {
    setupMocks();
    const result = await approveTokenCore(makeInput({ amount: "100" }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.transactionHash).toBe("0xtxhash");
      expect(result.approvedAmount).toBe("100");
      expect(result.spender).toBe(VALID_SPENDER);
      expect(result.symbol).toBe("DAI");
      expect(result.transactionLink).toBe("https://etherscan.io/tx/0xtxhash");
    }
  });

  it("handles max approval", async () => {
    setupMocks();
    const result = await approveTokenCore(makeInput({ amount: "max" }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.approvedAmount).toBe("unlimited");
    }
  });

  it("handles max approval case-insensitive", async () => {
    setupMocks();
    const result = await approveTokenCore(makeInput({ amount: " MAX " }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.approvedAmount).toBe("unlimited");
    }
  });

  it("computes gas used correctly", async () => {
    setupMocks();
    const result = await approveTokenCore(makeInput({}));
    expect(result.success).toBe(true);
    if (result.success) {
      // gasUsed=45000, gasPrice=25000000000 -> 1125000000000000
      expect(result.gasUsed).toBe("1125000000000000");
    }
  });
});

describe("approve-token - error handling", () => {
  it("fails when network resolution fails", async () => {
    setupMocks();
    mockGetChainIdFromNetwork.mockImplementation(() => {
      throw new Error("Unknown network: foochain");
    });
    const result = await approveTokenCore(makeInput({ network: "foochain" }));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Unknown network");
    }
  });

  it("fails when amount format is invalid", async () => {
    setupMocks();
    const result = await approveTokenCore(
      makeInput({ amount: "not-a-number" })
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Invalid amount format");
    }
  });

  it("fails when transaction reverts", async () => {
    setupMocks();
    mockExecuteContractCall.mockRejectedValueOnce(
      new Error("execution reverted: ERC20: approve from zero address")
    );
    const result = await approveTokenCore(makeInput({}));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Token approval failed");
    }
  });

  it("keeps a redirecting organization endpoint the user's fault through the metadata read", async () => {
    setupMocks();
    const redirect = new RpcUserEndpointError(USER_REDIRECT);
    mockRpcEvm.mockResolvedValue({
      manager: {
        hasPrivateRelayPrimary: () => false,
        resolveActiveRpcUrl: () => Promise.resolve("https://rpc.example.com"),
        executeWithFailover: () => Promise.reject(redirect),
      },
      route: TEST_ROUTE,
    });
    const result = await approveTokenCore(makeInput({}));
    expect(result).toMatchObject({
      success: false,
      error: `Failed to read token metadata: ${USER_REDIRECT}`,
      errorClass: ExecutionErrorType.USER,
    });
    // A platform URL's redirect carries no class: the classifier keeps it a platform fault.
    mockRpcEvm.mockResolvedValue({
      manager: {
        hasPrivateRelayPrimary: () => false,
        resolveActiveRpcUrl: () => Promise.resolve("https://rpc.example.com"),
        executeWithFailover: () =>
          Promise.reject(new Error("RPC failed on both endpoints: redirect")),
      },
      route: TEST_ROUTE,
    });
    const platform = await approveTokenCore(makeInput({}));
    expect(platform).toMatchObject({
      success: false,
      error:
        "Failed to read token metadata: RPC failed on both endpoints: redirect",
    });
    expect((platform as { errorClass?: unknown }).errorClass).toBeUndefined();
  });

  it("fails when wallet initialization fails", async () => {
    setupMocks();
    mockInitializeSigner.mockRejectedValueOnce(new Error("Wallet not found"));
    const result = await approveTokenCore(makeInput({}));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain(
        "Failed to initialize organization wallet"
      );
    }
  });
});

describe("approve-token - executedCall on direct send", () => {
  it("attaches executedCall when trace succeeds", async () => {
    setupMocks();
    mockTraceExecutedCall.mockResolvedValue(MOCK_EXECUTED_CALL);

    const result = await approveTokenCore(makeInput({ amount: "100" }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.executedCall).toEqual(MOCK_EXECUTED_CALL);
    }
  });

  it("runs the call trace after the wallet lock is released", async () => {
    setupMocks();
    let lockHeldDuringTrace: boolean | undefined;
    mockTraceExecutedCall.mockImplementation(() => {
      lockHeldDuringTrace = walletLock.held;
      return Promise.resolve(MOCK_EXECUTED_CALL);
    });

    const result = await approveTokenCore(makeInput({ amount: "100" }));

    expect(lockHeldDuringTrace).toBe(false);
    expect(result).toMatchObject({
      success: true,
      transactionHash: "0xtxhash",
      executedCall: MOCK_EXECUTED_CALL,
    });
  });

  it("omits executedCall when trace returns undefined (graceful degradation)", async () => {
    setupMocks();
    mockTraceExecutedCall.mockResolvedValue(undefined);

    const result = await approveTokenCore(makeInput({ amount: "100" }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.executedCall).toBeUndefined();
    }
  });

  it("calls traceExecutedCall with correct args", async () => {
    setupMocks();
    mockTraceExecutedCall.mockResolvedValue(undefined);

    await approveTokenCore(makeInput({ amount: "100" }));

    expect(mockTraceExecutedCall).toHaveBeenCalledWith(
      expect.objectContaining({ executeWithFailover: expect.any(Function) }),
      "0xtxhash",
      expect.objectContaining({ target: VALID_TOKEN, functionName: "approve" })
    );
  });
});

describe("approve-token stablecoin ceiling", () => {
  // approveTokenCore calls ERC-20 approve directly, so it never passes through
  // writeContractCore where the ceiling is applied. It was the one unbounded
  // allowance path the cap did not cover -- and the cheapest complete drain a
  // leaked key has, since the allowance is granted here and transferFrom
  // happens off platform afterwards where nothing checks.
  beforeEach(() => {
    tokenRegistry.rows = [
      {
        tokenAddress: VALID_TOKEN,
        decimals: 6,
        symbol: "USDC",
        isStablecoin: true,
      },
    ];
  });

  afterEach(() => {
    tokenRegistry.rows = [];
  });

  it("refuses an unlimited approval to a spender nothing accounts for", async () => {
    setupMocks();

    const result = await approveTokenCore(
      makeInput({ amount: "max", spenderAddress: UNKNOWN_SPENDER })
    );

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("per-transaction limit");
    }
  });

  it("refuses an over-cap approval to a spender nothing accounts for", async () => {
    setupMocks();

    const result = await approveTokenCore(
      makeInput({ amount: "5000", spenderAddress: UNKNOWN_SPENDER })
    );

    expect(result.success).toBe(false);
  });

  it("leaves an approval under the ceiling alone", async () => {
    setupMocks();

    const result = await approveTokenCore(makeInput({ amount: "10" }));

    expect(result.success).toBe(true);
  });

  // The case the allowlist exists to preserve, exercised against the REAL
  // protocol registry rather than a mock: approving max uint to a router the
  // platform already directs value at is how nearly every DeFi integration
  // works, and must keep working. VALID_SPENDER is one such contract.
  it("allows an unlimited approval to a contract a protocol already uses", async () => {
    setupMocks();

    const result = await approveTokenCore(
      makeInput({ amount: "max", spenderAddress: VALID_SPENDER })
    );

    expect(result.success).toBe(true);
  });

  it("does not engage for a token that is not a recognised stablecoin", async () => {
    setupMocks();
    tokenRegistry.rows = [];

    const result = await approveTokenCore(
      makeInput({ amount: "max", spenderAddress: UNKNOWN_SPENDER })
    );

    expect(result.success).toBe(true);
  });
});

describe("approveTokenCore pre-sign check on the sponsored route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
    sponsorship.on = true;
  });

  afterEach(() => {
    sponsorship.on = false;
  });

  it("ends the step on a refusal: nothing sponsored, nothing signed", async () => {
    mockRefuseSponsoredSpend.mockResolvedValueOnce({
      success: false,
      error: "Token approval failed: Error(paused)",
      rejection: { kind: "string-revert", reason: "paused" },
      broadcastAttempted: false,
    });

    const result = await approveTokenCore(makeInput({}));

    expect(result).toEqual({
      success: false,
      error: "Token approval failed: Error(paused)",
      rejection: { kind: "string-revert", reason: "paused" },
      broadcastAttempted: false,
    });
    expect(executeSponsoredContractTransaction).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
    const [, spend, context] = mockRefuseSponsoredSpend.mock.calls[0] ?? [];
    expect(spend.data).toBe(
      new ethers.Interface(ERC20_ABI).encodeFunctionData("approve", [
        VALID_SPENDER,
        BigInt("100000000000000000000"),
      ])
    );
    expect(spend).toMatchObject({
      from: "0xWalletAddress",
      to: VALID_TOKEN,
      valueWei: BigInt(0),
      token: null,
    });
    expect(context).toMatchObject({
      actionName: "approve-token",
      revertPrefix: "Token approval failed",
      token: null,
    });
    expect(context.contractInterface.getFunction("approve")).not.toBeNull();
    const [manager] = mockRefuseSponsoredSpend.mock.calls[0] ?? [];
    expect(manager).toBe(
      (await mockRpcEvm.mock.results.at(-1)?.value)?.manager
    );
  });

  it("goes on to the sponsored send when the check passes", async () => {
    mockRefuseSponsoredSpend.mockResolvedValueOnce(null);
    await approveTokenCore(makeInput({}));
    expect(executeSponsoredContractTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("approveTokenCore - fallback wallet", () => {
  const BACKUP = "0x4444444444444444444444444444444444444444";
  const BACKUP_WALLET = {
    id: "wallet-backup",
    address: BACKUP,
    turnkeySubOrgId: "sub-backup",
    isPrimary: false,
    source: WALLET_SOURCE.FALLBACK,
  };

  beforeEach(() => {
    setupMocks();
    sponsorship.on = true;
    walletLock.opened = [];
  });

  afterEach(() => {
    sponsorship.on = false;
  });

  it("checks, sponsors, signs and sends with the fallback wallet the check picks", async () => {
    walletForSpendSpy.mockImplementationOnce(() =>
      Promise.resolve({ ok: true as const, wallet: BACKUP_WALLET })
    );
    mockRefuseSponsoredSpend.mockResolvedValueOnce(null);

    // The sponsored send declines (null), so the step goes on to sign directly.
    const result = await approveTokenCore(makeInput({}));

    expect(result.success).toBe(true);
    expect(mockRefuseSponsoredSpend.mock.calls[0]?.[1]).toMatchObject({
      from: BACKUP,
    });
    expect(
      vi.mocked(executeSponsoredContractTransaction).mock.calls[0]?.[0]
    ).toMatchObject({ wallet: BACKUP_WALLET, walletAddress: BACKUP });
    expect(walletLock.opened).toEqual([
      [expect.objectContaining({ wallet: BACKUP_WALLET }), BACKUP],
    ]);
    expect(mockInitializeSigner.mock.calls[0]?.[2]).toEqual(BACKUP_WALLET);
    expect(mockExecuteContractCall).toHaveBeenCalledTimes(1);
  });

  it("gives the fallback check the step's own gas settings", async () => {
    let need: { gas?: Record<string, unknown> } | null = null;
    walletForSpendSpy.mockImplementationOnce(async (input) => {
      need = (await input.need()) as typeof need;
      return { ok: true as const, wallet: input.chosen };
    });
    mockRefuseSponsoredSpend.mockResolvedValueOnce(null);

    await approveTokenCore(makeInput({ gasLimitMultiplier: "1.5" }));

    expect(need).toMatchObject({ gas: { multiplierOverride: 1.5 } });
  });
});
