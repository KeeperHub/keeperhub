import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/org-wallets/run-wallet", async () =>
  (await import("../mocks/step-mocks")).primaryRunWallet()
);
vi.mock("@/lib/org-wallets/fallback", async () =>
  (await import("../mocks/step-mocks")).noWalletFallback()
);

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

vi.mock("@/lib/web3/decode-revert-error", () => ({
  classifyRevert: vi.fn().mockReturnValue({ kind: "unknown" }),
  formatContractError: vi.fn().mockReturnValue("contract error"),
}));

const sponsorship = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/web3/turnkey-sponsorship-config", () => ({
  isSponsorshipSupported: () => sponsorship.on,
}));

const mockResolveForWrite = vi.hoisted(() => vi.fn());
vi.mock("@/lib/web3/ui-multiplier", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/web3/ui-multiplier")>();
  mockResolveForWrite.mockImplementation(real.resolveForWrite);
  return { ...real, resolveForWrite: mockResolveForWrite };
});

const mockRefuseSponsoredSpend = vi.hoisted(() => vi.fn());
vi.mock("@/lib/org-wallets/preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-wallets/preflight")>()),
  refuseSponsoredSpend: (...args: unknown[]) =>
    mockRefuseSponsoredSpend(...args),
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
  executeSponsoredContractTransaction: vi.fn().mockResolvedValue(null),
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
    {
      name: "transfer",
      type: "function",
      inputs: [
        { name: "to", type: "address" },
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
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { WALLET_SOURCE } from "@/lib/org-wallets/constants";
import { RpcUserEndpointError } from "@/lib/rpc/providers";
import { executeSponsoredContractTransaction } from "@/lib/web3/sponsored-transaction-manager";
import { initializeWalletSigner } from "@/lib/web3/wallet-helpers";
import type { TransferTokenCoreInput } from "@/plugins/web3/steps/transfer-token-core";
import { transferTokenCore } from "@/plugins/web3/steps/transfer-token-core";
import { walletForSpendSpy } from "../mocks/step-mocks";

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

describe("transferTokenCore pre-sign check on the sponsored route", () => {
  beforeEach(() => {
    setupMocks();
    sponsorship.on = true;
  });

  afterEach(() => {
    sponsorship.on = false;
  });

  it("ends the step on a refusal, with the token amount checked", async () => {
    mockRefuseSponsoredSpend.mockResolvedValueOnce({
      success: false,
      error: "Insufficient USDC balance. Have: 1.0, Need: 10.0",
      broadcastAttempted: false,
    });

    const result = await transferTokenCore(makeInput());

    expect(result).toEqual({
      success: false,
      error: "Insufficient USDC balance. Have: 1.0, Need: 10.0",
      broadcastAttempted: false,
    });
    expect(executeSponsoredContractTransaction).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
    const amount = BigInt("10000000000000000000");
    const [, spend, context] = mockRefuseSponsoredSpend.mock.calls[0] ?? [];
    expect(spend).toMatchObject({
      from: "0xWalletAddress",
      to: VALID_TOKEN,
      valueWei: BigInt(0),
      token: { address: VALID_TOKEN, amount },
    });
    expect(spend.data).toBe(
      new ethers.Interface(ERC20_ABI).encodeFunctionData("transfer", [
        VALID_RECIPIENT,
        amount,
      ])
    );
    expect(context).toMatchObject({
      actionName: "transfer-token",
      revertPrefix: "Token transfer failed",
      token: { symbol: "USDC", typedAmount: "10" },
    });
    expect(context.contractInterface.getFunction("transfer")).not.toBeNull();
    expect(context.token.format(amount)).toBe("10.0");
    const { rpc } = await import("@/lib/rpc/engine");
    const [manager] = mockRefuseSponsoredSpend.mock.calls[0] ?? [];
    expect(manager).toBe(
      (await vi.mocked(rpc.evm).mock.results.at(-1)?.value)?.manager
    );
  });

  it("checks raw units but words UI units on a scaled (ERC-8056) token", async () => {
    const unit = BigInt("1000000000000000000");
    mockResolveForWrite.mockResolvedValueOnce({
      ok: true,
      multiplier: unit * BigInt(2),
    });
    mockRefuseSponsoredSpend.mockResolvedValueOnce(null);

    await transferTokenCore(makeInput());

    // 10 typed UI units are 5 raw at a 2x multiplier.
    const raw = BigInt("5000000000000000000");
    const [, spend, context] = mockRefuseSponsoredSpend.mock.calls[0] ?? [];
    expect(spend.token.amount).toBe(raw);
    expect(context.token.format(raw)).toBe("10.0");
  });

  it("goes on to the sponsored send when the check passes", async () => {
    mockRefuseSponsoredSpend.mockResolvedValueOnce(null);
    await transferTokenCore(makeInput());
    expect(executeSponsoredContractTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("transferTokenCore - fallback wallet", () => {
  const BACKUP = "0x4444444444444444444444444444444444444444";
  const BACKUP_WALLET = {
    id: "wallet-backup",
    address: BACKUP,
    turnkeySubOrgId: "sub-backup",
    isPrimary: false,
    source: WALLET_SOURCE.FALLBACK,
  };

  beforeEach(() => {
    sponsorship.on = true;
    walletLock.opened = [];
  });

  afterEach(() => {
    sponsorship.on = false;
  });

  it("fails before anything is signed when both wallets are short", async () => {
    walletForSpendSpy.mockImplementationOnce(() =>
      Promise.resolve({
        ok: false as const,
        code: "INSUFFICIENT_BALANCE",
        message: "Insufficient wallet balance: neither wallet can pay.",
      })
    );

    const result = await transferTokenCore(makeInput());

    expect(result).toMatchObject({
      success: false,
      error: "Insufficient wallet balance: neither wallet can pay.",
    });
    expect(executeSponsoredContractTransaction).not.toHaveBeenCalled();
    expect(walletLock.opened).toEqual([]);
    expect(initializeWalletSigner).not.toHaveBeenCalled();
  });

  it("checks, sponsors, signs and sends with the fallback wallet the check picks", async () => {
    walletForSpendSpy.mockImplementationOnce(() =>
      Promise.resolve({ ok: true as const, wallet: BACKUP_WALLET })
    );
    mockRefuseSponsoredSpend.mockResolvedValueOnce(null);

    // The sponsored send declines (null), so the step goes on to sign directly.
    const result = await transferTokenCore(makeInput());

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
    expect(vi.mocked(initializeWalletSigner).mock.calls[0]?.[2]).toEqual(
      BACKUP_WALLET
    );
    expect(mockExecuteContractCall).toHaveBeenCalledTimes(1);
  });

  it("gives the fallback check the step's own gas settings", async () => {
    let need: { gas?: Record<string, unknown> } | null = null;
    walletForSpendSpy.mockImplementationOnce(async (input) => {
      need = (await input.need()) as typeof need;
      return { ok: true as const, wallet: input.chosen };
    });
    mockRefuseSponsoredSpend.mockResolvedValueOnce(null);

    await transferTokenCore(makeInput({ gasLimitMultiplier: "1.5" }));

    expect(need).toMatchObject({ gas: { multiplierOverride: 1.5 } });
  });
});
