import { encodeFunctionData } from "viem";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

const DIRECT_ID_PREFIX_REGEX = /^direct-/;

vi.mock("server-only", () => ({}));
vi.mock("@/lib/org-wallets/run-wallet", async () =>
  (await import("../mocks/step-mocks")).primaryRunWallet()
);
const fallbackSpy = vi.hoisted(() => ({
  walletForSpend: vi.fn(
    (input: {
      chosen: unknown;
    }): Promise<
      | { ok: boolean; wallet: unknown }
      | { ok: false; code: string; message: string }
    > => Promise.resolve({ ok: true, wallet: input.chosen })
  ),
}));
vi.mock("@/lib/org-wallets/fallback", () => fallbackSpy);
// The ceiling's org payers: the wallet the getOrganizationWalletAddress mock gives.
vi.mock("@/lib/org-wallets/repository", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listWalletAddressesEverHeld: () =>
    Promise.resolve(["0xwalletaddress1234567890123456789012345678"]),
}));

// supported_tokens rows the stablecoin ceiling reads, set per test.
const registry = vi.hoisted(() => ({
  tokenRows: [] as Array<{
    tokenAddress: string;
    decimals: number;
    symbol: string;
    isStablecoin: boolean;
  }>,
  // safe_wallets rows feeding the ceiling's org-payer set.
  safeRows: [] as Array<{ safeAddress: string }>,
}));

const {
  mockBuildErrorDecodeInterface,
  mockRefuseSponsoredSpend,
  mockIsGasSponsorshipEnabled,
  mockExecuteSponsoredContractTransaction,
  mockResolveSponsoredSendError,
  mockFindExplorerConfig,
  mockExplorerGetTransactionUrl,
} = vi.hoisted(() => ({
  mockBuildErrorDecodeInterface: vi.fn(),
  mockRefuseSponsoredSpend: vi.fn().mockResolvedValue(null),
  mockIsGasSponsorshipEnabled: vi.fn().mockReturnValue(false),
  mockExecuteSponsoredContractTransaction: vi.fn().mockResolvedValue(null),
  mockResolveSponsoredSendError: vi.fn().mockReturnValue({ fallback: true }),
  mockFindExplorerConfig: vi.fn().mockResolvedValue(null),
  mockExplorerGetTransactionUrl: vi
    .fn()
    .mockReturnValue("https://etherscan.io/tx/0xsponsored"),
}));

vi.mock("@/lib/workflow/executor/step-handler", async () =>
  (await import("../mocks/step-mocks")).stepHandlerPassthrough()
);

vi.mock("@/lib/metrics/instrumentation/plugin", async () =>
  (await import("../mocks/step-mocks")).pluginMetricsPassthrough()
);

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    VALIDATION: "validation",
    NETWORK_RPC: "network_rpc",
    EXTERNAL_SERVICE: "external_service",
    TRANSACTION: "transaction",
    CONFIGURATION: "configuration",
  },
  logInfo: vi.fn(),
  logUserError: vi.fn(),
  logSystemWarn: vi.fn(),
  logSecurityEvent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    // Branches on the selected columns, the only thing separating the
    // ceiling's two reads through this stub.
    select: (columns?: Record<string, unknown>) => {
      const rows =
        columns !== undefined && "safeAddress" in columns
          ? registry.safeRows
          : registry.tokenRows;
      return {
        from: () => ({
          // The stablecoin ceiling awaits where() directly (it reads the chain's
          // whole token list); other lookups end in limit().
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () => Promise.resolve([]),
            }),
        }),
      };
    },
    query: {
      explorerConfigs: {
        findFirst: (...args: unknown[]) => mockFindExplorerConfig(...args),
      },
    },
  },
}));

vi.mock("@/lib/db/schema", () => ({
  workflowExecutions: { id: "id", userId: "userId", workflowId: "workflowId" },
  safeWallets: {
    organizationId: "organizationId",
    chainId: "chainId",
    safeAddress: "safeAddress",
  },
  explorerConfigs: { chainId: "chainId" },
  supportedTokens: {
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
  // KEEP-966: lib/db/schema-extensions.ts's new directExecutions.receipts
  // column default (sql`'[]'::jsonb`) is evaluated at module-import time, so
  // this transitively-loaded mock needs a stand-in tagged-template function.
  sql: () => ({}),
}));

// Mock generateId as a spy returning a deterministic test value
const mockGenerateId = vi.fn().mockReturnValue("test-unique-id");
vi.mock("@/lib/utils/id", () => ({
  generateId: () => mockGenerateId(),
}));

// Spread the real module so applyFailOnError's resolveFailOnError and
// redactAllUrls run for real; only getErrorMessage is stubbed, as before.
vi.mock("@/lib/utils", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/utils")>("@/lib/utils");
  return {
    ...actual,
    ...(await import("../mocks/step-mocks")).utilsGetErrorMessage(),
  };
});

vi.mock("@/lib/rpc/network-utils", () => ({
  getChainIdFromNetwork: vi.fn().mockReturnValue(1),
}));

const { mockGetChainBuilderRpcUrls } = vi.hoisted(() => ({
  mockGetChainBuilderRpcUrls: vi.fn().mockResolvedValue(undefined),
}));

const { mockRpcManager } = vi.hoisted(() => ({
  mockRpcManager: {
    hasPrivateRelayPrimary: () => false,
    resolveActiveRpcUrl: vi.fn().mockResolvedValue("https://rpc.example.com"),
  },
}));
vi.mock("@/lib/rpc/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/engine")>()),
  builderRpcUrlsFor: (...args: unknown[]) =>
    mockGetChainBuilderRpcUrls(...args),
  rpc: {
    evm: vi.fn().mockResolvedValue({
      manager: mockRpcManager,
      route: {
        chain: { chainId: 1, name: "Ethereum" },
        primary: { role: "primary" },
        ownRpcOnly: false,
      },
    }),
    solana: vi.fn(),
    route: vi.fn(),
  },
}));

vi.mock("ethers", () => ({
  ethers: {
    isAddress: vi.fn().mockReturnValue(true),
    Interface: vi.fn().mockImplementation(() => ({})),
    Contract: vi.fn().mockImplementation(() => ({})),
    JsonRpcProvider: vi.fn().mockImplementation(() => ({})),
    parseEther: vi.fn().mockReturnValue(BigInt(0)),
  },
}));

vi.mock("@/lib/explorer", () => ({
  getAddressUrl: vi.fn().mockReturnValue("https://etherscan.io/address/0x1234"),
  getTxUrl: vi.fn().mockReturnValue("https://etherscan.io/tx/0xhash"),
  getTransactionUrl: (...args: unknown[]) =>
    mockExplorerGetTransactionUrl(...args),
}));

// asRawFunctionArgs stays real: it is what decides whether functionArgs is
// absent, an array or a string to parse, and stubbing it would leave that
// decision untested. The two shaping helpers remain identity stubs.
vi.mock("@/lib/abi/struct-args", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/abi/struct-args")>()),
  reshapeArgsForAbi: vi.fn().mockImplementation((args: unknown[]) => args),
  coerceArgsForAbi: vi.fn().mockImplementation((args: unknown[]) => args),
}));

vi.mock("@/lib/abi/function-key", () => ({
  getAbiFunctionKey: vi.fn().mockReturnValue("transfer"),
}));

// Snapshot the args the stablecoin ceiling read at the moment it ran. The
// core mutates the same array in place when it writes the payer argument,
// so reading the recorded params object afterwards would show the final
// value whether the check ran before or after the overwrite and could prove
// nothing about ordering. The check itself stays real so the token-rows
// cases still exercise the real matcher.
let stablecoinCeilingArgsAtCall: unknown[] | undefined;
vi.mock("@/lib/execute/stablecoin-cap", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/execute/stablecoin-cap")>();
  return {
    ...actual,
    checkStablecoinContractCall: (
      params: Parameters<typeof actual.checkStablecoinContractCall>[0]
    ) => {
      stablecoinCeilingArgsAtCall = [...params.args];
      return actual.checkStablecoinContractCall(params);
    },
  };
});

// Spy on executeContractCall so tests can inspect the gasOverrides arg.
// Hoisted so the mock factory below sees an initialized value at module load.
const { mockExecuteContractCall, mockGetTransactionUrl } = vi.hoisted(() => ({
  mockExecuteContractCall: vi.fn().mockResolvedValue({
    hash: "0xhash",
    gasUsed: BigInt(21_000),
    effectiveGasPrice: BigInt(1_000_000_000),
  }),
  mockGetTransactionUrl: vi
    .fn()
    .mockResolvedValue("https://etherscan.io/tx/0xhash"),
}));
vi.mock("@/lib/web3/chain-adapter", () => ({
  getChainAdapter: vi.fn().mockReturnValue({
    executeContractCall: mockExecuteContractCall,
    getTransactionUrl: mockGetTransactionUrl,
  }),
}));

vi.mock("@/lib/web3/decode-revert-error", () => ({
  formatContractError: vi.fn().mockReturnValue("contract error"),
  classifyRevert: vi.fn().mockReturnValue({ kind: "unknown" }),
}));

const { mockMaxFeeBelowBaseFeeError } = vi.hoisted(() => ({
  mockMaxFeeBelowBaseFeeError: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/web3/max-fee-check", () => ({
  maxFeeBelowBaseFeeError: (...args: unknown[]) =>
    mockMaxFeeBelowBaseFeeError(...args),
}));

vi.mock("@/lib/web3/gas-defaults", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/gas-defaults")>()),
  resolveGasLimitOverrides: vi.fn().mockReturnValue({
    multiplierOverride: undefined,
    gasLimitOverride: undefined,
  }),
}));

vi.mock("@/lib/web3/resolve-org-context", () => ({
  resolveOrganizationContext: vi.fn().mockResolvedValue({
    success: true,
    organizationId: "org-1",
    userId: "user-1",
  }),
}));

vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: vi
    .fn()
    .mockResolvedValue("0xwalletaddress1234567890123456789012345678"),
  initializeWalletSigner: vi.fn().mockResolvedValue({
    getAddress: vi
      .fn()
      .mockResolvedValue("0xwalletaddress1234567890123456789012345678"),
  }),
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

vi.mock("@/lib/web3/sponsored-transaction-manager", () => ({
  executeSponsoredContractTransaction: (...args: unknown[]) =>
    mockExecuteSponsoredContractTransaction(...args),
}));

vi.mock("@/lib/web3/extra-error-abis", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/web3/extra-error-abis")>();
  mockBuildErrorDecodeInterface.mockImplementation(
    actual.buildErrorDecodeInterface
  );
  return {
    ...actual,
    buildErrorDecodeInterface: (
      ...args: Parameters<typeof actual.buildErrorDecodeInterface>
    ) => mockBuildErrorDecodeInterface(...args),
  };
});

vi.mock("@/lib/org-wallets/preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-wallets/preflight")>()),
  refuseSponsoredSpend: (...args: unknown[]) =>
    mockRefuseSponsoredSpend(...args),
}));

vi.mock("@/lib/web3/sponsored-send-error", () => ({
  resolveSponsoredSendError: (...args: unknown[]) =>
    mockResolveSponsoredSendError(...args),
}));

vi.mock("@/lib/web3/sponsorship-feature-flag", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/web3/sponsorship-feature-flag")
  >()),
  isGasSponsorshipEnabled: () => mockIsGasSponsorshipEnabled(),
}));

vi.mock("@/lib/safe/execute-as-safe", () => ({
  executeContractCallAsSafe: vi.fn(),
  executeContractCallAsRole: vi.fn(),
  executeNativeTransferAsSafe: vi.fn(),
}));

const mockTraceExecutedCall = vi.fn();
vi.mock("@/lib/web3/trace-executed-call", () => ({
  traceExecutedCall: (...args: unknown[]) => mockTraceExecutedCall(...args),
}));

// The bundle route and send, stubbed per test; the real ones otherwise.
const bundleStub = vi.hoisted(() => ({
  prepare: undefined as ((...args: unknown[]) => unknown) | undefined,
  write: undefined as ((...args: unknown[]) => unknown) | undefined,
  replay: undefined as ((...args: unknown[]) => unknown) | undefined,
}));
vi.mock(
  "@/plugins/web3/steps/write-contract-bundle",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/plugins/web3/steps/write-contract-bundle")
      >();
    return {
      ...actual,
      prepareBundleRoute: (...args: unknown[]) =>
        bundleStub.prepare
          ? bundleStub.prepare(...args)
          : actual.prepareBundleRoute(
              ...(args as Parameters<typeof actual.prepareBundleRoute>)
            ),
      writeAsBundle: (...args: unknown[]) =>
        bundleStub.write
          ? bundleStub.write(...args)
          : actual.writeAsBundle(
              ...(args as Parameters<typeof actual.writeAsBundle>)
            ),
      sentBundleResult: (...args: unknown[]) =>
        bundleStub.replay
          ? bundleStub.replay(...args)
          : actual.sentBundleResult(
              ...(args as Parameters<typeof actual.sentBundleResult>)
            ),
    };
  }
);

// Capture txContext passed to withNonceSession
let capturedTxContext: Record<string, unknown> | null = null;
const walletLock = vi.hoisted(() => ({ held: false }));
vi.mock("@/lib/web3/transaction-manager", () => ({
  withNonceSession: vi.fn(
    async (
      txContext: Record<string, unknown>,
      _walletAddress: unknown,
      fn: (session: unknown) => unknown
    ) => {
      capturedTxContext = txContext;
      walletLock.held = true;
      try {
        return await fn({
          walletAddress: "0xwalletaddress",
          chainId: 1,
          executionId: txContext.executionId,
          currentNonce: 5,
          startedAt: new Date(),
        });
      } finally {
        walletLock.held = false;
      }
    }
  ),
}));

import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { ErrorCategory, logSystemWarn, logUserError } from "@/lib/logging";
import {
  RPC_SELECTION_CONFIG_KEY,
  RpcPurpose,
  RpcRouteError,
  RpcRouteErrorCode,
  RpcScopeKind,
  RpcSelectionMode,
  rpc,
} from "@/lib/rpc/engine";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import {
  PrivateRelayUnavailableError,
  RpcRelayTransportError,
} from "@/lib/rpc/providers/transport-error";
import {
  executeContractCallAsRole,
  executeContractCallAsSafe,
} from "@/lib/safe/execute-as-safe";
import {
  SENDER_NOT_CHOSEN,
  SenderNotChosenError,
} from "@/lib/safe/sender-not-chosen";
import { resolveSignerForNode } from "@/lib/safe/signer-resolver";
import { resolveGasLimitOverrides } from "@/lib/web3/gas-defaults";
import { GasLimitTooLowError } from "@/lib/web3/gas-limit-error";
import {
  NextBlockSimulationUnsupportedError,
  tagNextBlockSimulation,
} from "@/lib/web3/next-block-simulation";
import { OnChainPendingError } from "@/lib/web3/onchain-revert";
import { PreBroadcastNetworkError } from "@/lib/web3/submit-signed";
// Import mocks for assertion
import { initializeWalletSigner } from "@/lib/web3/wallet-helpers";
// Import SUT after all mocks
import {
  applyFailOnError,
  writeContractCore,
} from "@/plugins/web3/steps/write-contract-core";

const VALID_ABI = JSON.stringify([
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
]);

const MOCK_EXECUTED_CALL = {
  contractAddress: "0x1234567890123456789012345678901234567890",
  from: "0x00000000000000000000000000000000000000d1",
  functionName: "transfer",
  functionSignature: "transfer(address,uint256)",
  args: { to: "0xrecipient", amount: "1000" },
  sponsored: false,
  topLevelTo: "0x1234567890123456789012345678901234567890",
  reverted: false,
};

const USDC_CONTRACT = "0x1234567890123456789012345678901234567890";

describe("writeContractCore stablecoin ceiling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
  });

  it("refuses an over-cap USDC transfer routed through a raw contract call", async () => {
    // The contract-call, protocol-action, check-and-execute and node APIs all
    // reach this core with a caller-supplied address, ABI and args, and they
    // reserve only native value -- which an ERC-20 transfer does not carry. A
    // ceiling on the transfer route alone would just have said which door to
    // use.
    registry.tokenRows = [
      {
        tokenAddress: USDC_CONTRACT,
        decimals: 6,
        symbol: "USDC",
        isStablecoin: true,
      },
    ];

    const result = await writeContractCore({
      contractAddress: USDC_CONTRACT,
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      functionArgs: JSON.stringify([
        "0x1111111111111111111111111111111111111111",
        "10000000000",
      ]),
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("per-transaction limit");
    }
    // Refused before the nonce session, so nothing is signed.
    expect(initializeWalletSigner).not.toHaveBeenCalled();
  });

  it("allows an under-cap USDC transfer through the same path", async () => {
    registry.tokenRows = [
      {
        tokenAddress: USDC_CONTRACT,
        decimals: 6,
        symbol: "USDC",
        isStablecoin: true,
      },
    ];

    const result = await writeContractCore({
      contractAddress: USDC_CONTRACT,
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      functionArgs: JSON.stringify([
        "0x1111111111111111111111111111111111111111",
        "1000000",
      ]),
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
  });
});

describe("writeContractCore step with no sender chosen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
  });

  it("refuses with a user error before anything is signed", async () => {
    vi.mocked(resolveSignerForNode).mockRejectedValueOnce(
      new SenderNotChosenError()
    );

    const result = await writeContractCore({
      contractAddress: USDC_CONTRACT,
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      functionArgs: JSON.stringify([
        "0x1111111111111111111111111111111111111111",
        "1000",
      ]),
      web3Connection: SENDER_NOT_CHOSEN,
      _context: { organizationId: "org-1" },
    });

    expect(result).toMatchObject({
      success: false,
      error: new SenderNotChosenError().message,
      errorClass: ExecutionErrorType.USER,
    });
    expect(resolveSignerForNode).toHaveBeenCalledWith(
      expect.objectContaining({ web3Connection: SENDER_NOT_CHOSEN })
    );
    expect(initializeWalletSigner).not.toHaveBeenCalled();
    expect(mockExecuteSponsoredContractTransaction).not.toHaveBeenCalled();
  });
});

describe("writeContractCore executedCall on direct send", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
    mockTraceExecutedCall.mockResolvedValue(undefined);
  });

  it("attaches executedCall when trace succeeds", async () => {
    mockTraceExecutedCall.mockResolvedValue(MOCK_EXECUTED_CALL);

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.executedCall).toEqual(MOCK_EXECUTED_CALL);
    }
  });

  it("sends even when the trace's read RPC cannot be resolved", async () => {
    // A relay manager sends; the public read RPC for the trace fails to resolve.
    vi.mocked(rpc.evm)
      .mockResolvedValueOnce({
        manager: {
          hasPrivateRelayPrimary: () => true,
          assertPrivateRelayChain: vi.fn().mockResolvedValue(undefined),
          resolveActiveRpcUrl: vi
            .fn()
            .mockResolvedValue("https://relay.example"),
        },
        route: {
          chain: { chainId: 1, name: "Ethereum" },
          primary: { role: "private" },
          ownRpcOnly: false,
        },
      } as never)
      .mockRejectedValueOnce(new Error("database blip"));

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.executedCall).toBeUndefined();
    }
    expect(vi.mocked(rpc.evm)).toHaveBeenCalledTimes(2);
    expect(mockTraceExecutedCall).not.toHaveBeenCalled();
    expect(vi.mocked(logSystemWarn)).toHaveBeenCalledWith(
      ErrorCategory.NETWORK_RPC,
      "[Write Contract] Read RPC unavailable after the send, trace skipped",
      expect.any(Error),
      expect.objectContaining({ action_name: "write-contract" })
    );
  });

  it("runs the call trace after the wallet lock is released", async () => {
    let lockHeldDuringTrace: boolean | undefined;
    mockTraceExecutedCall.mockImplementation(() => {
      lockHeldDuringTrace = walletLock.held;
      return Promise.resolve(MOCK_EXECUTED_CALL);
    });

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(lockHeldDuringTrace).toBe(false);
    expect(result).toMatchObject({
      success: true,
      transactionHash: "0xhash",
      executedCall: MOCK_EXECUTED_CALL,
    });
  });

  it("omits executedCall when trace returns undefined (graceful degradation)", async () => {
    mockTraceExecutedCall.mockResolvedValue(undefined);

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.executedCall).toBeUndefined();
    }
  });
});

describe("writeContractCore unique execution ID", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    mockGenerateId.mockReturnValue("test-unique-id");
  });

  it("should generate unique execution ID when no context executionId provided", async () => {
    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(capturedTxContext).not.toBeNull();
    expect(capturedTxContext?.executionId).toMatch(DIRECT_ID_PREFIX_REGEX);
    expect(capturedTxContext?.executionId).not.toBe("direct-execution");
    expect(mockGenerateId).toHaveBeenCalled();
  });

  it("should use provided context executionId when available", async () => {
    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { executionId: "wf-exec-123", organizationId: "org-1" },
    });

    expect(capturedTxContext).not.toBeNull();
    expect(capturedTxContext?.executionId).toBe("wf-exec-123");
  });
});

describe("writeContractCore signer chain ID", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
  });

  it("should resolve the route for the network's chainId", async () => {
    vi.mocked(getChainIdFromNetwork).mockReturnValue(11_155_111);

    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "11155111",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(vi.mocked(rpc.evm).mock.calls[0]?.[1]).toBe(11_155_111);
    expect(initializeWalletSigner).toHaveBeenCalledWith(
      "org-1",
      mockRpcManager,
      expect.objectContaining({ id: "wallet-primary" })
    );
  });

  it("scopes the route to the organization and the node's RPC selection", async () => {
    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "1",
      abi: VALID_ABI,
      abiFunction: "transfer",
      [RPC_SELECTION_CONFIG_KEY]: "config-1",
      _context: { organizationId: "org-1" },
    });

    expect(vi.mocked(rpc.evm).mock.calls[0]?.[0]).toMatchObject({
      kind: RpcScopeKind.ORG,
      organizationId: "org-1",
      selection: { mode: RpcSelectionMode.CONFIG, configId: "config-1" },
    });
  });

  it("should pass mainnet chainId when network is mainnet", async () => {
    vi.mocked(getChainIdFromNetwork).mockReturnValue(1);

    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "1",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(vi.mocked(rpc.evm).mock.calls[0]?.[1]).toBe(1);
    expect(initializeWalletSigner).toHaveBeenCalledWith(
      "org-1",
      mockRpcManager,
      expect.objectContaining({ id: "wallet-primary" })
    );
  });
});

describe("writeContractCore priorityFeeGwei override", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    mockExecuteContractCall.mockResolvedValue({
      hash: "0xhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
    });
  });

  it("forwards priorityFeeGwei in wei into adapter gasOverrides.priorityFeeOverride", async () => {
    const fiveGweiWei = BigInt(5e9);

    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: VALID_ABI,
      abiFunction: "transfer",
      priorityFeeGwei: "5",
      _context: { organizationId: "org-1" },
    });

    expect(mockExecuteContractCall).toHaveBeenCalled();
    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      gasOverrides: { priorityFeeOverride?: bigint };
    };
    expect(optionsArg.gasOverrides.priorityFeeOverride).toBe(fiveGweiWei);
  });

  it("omits priorityFeeOverride from gasOverrides when input is missing", async () => {
    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(mockExecuteContractCall).toHaveBeenCalled();
    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      gasOverrides: { priorityFeeOverride?: bigint };
    };
    expect(optionsArg.gasOverrides.priorityFeeOverride).toBeUndefined();
  });

  it("fails a malformed priorityFeeGwei as a USER error without sending", async () => {
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: VALID_ABI,
      abiFunction: "transfer",
      priorityFeeGwei: "3gwei",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorClass).toBe(ExecutionErrorType.USER);
      expect(result.error).toMatch(/positive decimal number in gwei/);
    }
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });
});

describe("writeContractCore maxFeeGwei cap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    mockMaxFeeBelowBaseFeeError.mockResolvedValue(undefined);
    mockExecuteContractCall.mockResolvedValue({
      hash: "0xhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
    });
  });

  it("forwards the cap in wei into adapter gasOverrides.maxFeeOverride", async () => {
    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: VALID_ABI,
      abiFunction: "transfer",
      maxFeeGwei: "50",
      _context: { organizationId: "org-1" },
    });

    expect(mockMaxFeeBelowBaseFeeError).toHaveBeenCalledWith(
      expect.anything(),
      BigInt(50e9)
    );
    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      gasOverrides: { maxFeeOverride?: bigint };
    };
    expect(optionsArg.gasOverrides.maxFeeOverride).toBe(BigInt(50e9));
  });

  it("fails as an EXTERNAL error without sending when the cap is below the next base fee", async () => {
    mockMaxFeeBelowBaseFeeError.mockResolvedValueOnce(
      "Max fee 1 gwei is below the next block's base fee of 2 gwei"
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: VALID_ABI,
      abiFunction: "transfer",
      maxFeeGwei: "1",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorClass).toBe(ExecutionErrorType.EXTERNAL);
      expect(result.error).toMatch(/below the next block's base fee/);
    }
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("refuses a cap below the priority fee before any RPC call", async () => {
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: VALID_ABI,
      abiFunction: "transfer",
      priorityFeeGwei: "5",
      maxFeeGwei: "3",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe("Max fee must be at least the priority fee");
    }
    expect(mockMaxFeeBelowBaseFeeError).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("skips the base-fee check when no cap is set", async () => {
    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(mockMaxFeeBelowBaseFeeError).not.toHaveBeenCalled();
    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      gasOverrides: { maxFeeOverride?: bigint };
    };
    expect(optionsArg.gasOverrides.maxFeeOverride).toBeUndefined();
  });

  it("leaves a bundle step's cap check to the bundle send, after its replay and in-flight checks", async () => {
    mockMaxFeeBelowBaseFeeError.mockResolvedValue(
      "Max fee 1 gwei is below the next block's base fee of 2 gwei"
    );
    const write = vi.fn(async () => ({
      success: true,
      route: "skipped-in-flight",
    }));
    bundleStub.prepare = async () => ({ ok: true, route: {} });
    bundleStub.write = write;
    try {
      const result = await writeContractCore({
        contractAddress: "0x1234567890123456789012345678901234567890",
        network: "16602",
        abi: VALID_ABI,
        abiFunction: "transfer",
        maxFeeGwei: "1",
        sendMode: "bundle",
        allowBundle: true,
        _context: { organizationId: "org-1" },
      });
      expect(result).toEqual({ success: true, route: "skipped-in-flight" });
      expect(mockMaxFeeBelowBaseFeeError).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledWith(
        expect.objectContaining({
          gas: expect.objectContaining({ maxFeeOverride: BigInt(1e9) }),
        })
      );
    } finally {
      bundleStub.prepare = undefined;
      bundleStub.write = undefined;
      mockMaxFeeBelowBaseFeeError.mockResolvedValue(undefined);
    }
  });
});

describe("writeContractCore: a resumed bundle step that already sent its bundle", () => {
  const STEP_CONTEXT = {
    organizationId: "org-1",
    executionId: "exec-1",
    workflowId: "wf-1",
    nodeId: "write-1",
    nodeName: "Kick",
    nodeType: "web3/write-contract",
  };
  const LANDED = { success: true, included: true, transactionHash: "0xab" };
  const bundleInput = {
    contractAddress: "0x1234567890123456789012345678901234567890",
    network: "16602",
    abi: VALID_ABI,
    abiFunction: "transfer",
    sendMode: "bundle",
    allowBundle: true,
    _context: STEP_CONTEXT,
  };

  afterEach(() => {
    bundleStub.prepare = undefined;
    bundleStub.write = undefined;
    bundleStub.replay = undefined;
  });

  it("returns its bundle's result before the route, ceiling, wallet and signer checks", async () => {
    const prepare = vi.fn();
    bundleStub.prepare = prepare;
    bundleStub.replay = vi.fn(async () => LANDED);
    vi.mocked(resolveSignerForNode).mockClear();
    stablecoinCeilingArgsAtCall = undefined;
    expect(await writeContractCore(bundleInput)).toEqual(LANDED);
    expect(bundleStub.replay).toHaveBeenCalledWith(
      expect.objectContaining({
        route: expect.objectContaining({
          executionId: "exec-1",
          mode: "bundle",
        }),
      })
    );
    expect(prepare).not.toHaveBeenCalled();
    expect(stablecoinCeilingArgsAtCall).toBeUndefined();
    expect(resolveSignerForNode).not.toHaveBeenCalled();
  });

  it("an early replay of a landed bundle traces the call once, like the send path", async () => {
    mockTraceExecutedCall.mockClear();
    mockTraceExecutedCall.mockResolvedValueOnce({ functionName: "transfer" });
    bundleStub.replay = vi.fn(async (...args: unknown[]) => {
      const [write] = args as [
        { traceExecuted: (hash: string, options: unknown) => Promise<unknown> },
      ];
      return {
        ...LANDED,
        executedCall: await write.traceExecuted("0xab", {}),
      };
    });
    expect(await writeContractCore(bundleInput)).toMatchObject({
      ...LANDED,
      executedCall: { functionName: "transfer" },
    });
    expect(mockTraceExecutedCall).toHaveBeenCalledTimes(1);
  });

  it("hands the replay a recorder for the wallet whose send it replays", async () => {
    const replay = vi.fn(async () => LANDED);
    bundleStub.replay = replay;
    await writeContractCore(bundleInput);
    const [write] = replay.mock.calls[0] as unknown as [
      { noteWallet?: (address: string) => Promise<void> },
    ];
    expect(write.noteWallet).toBeTypeOf("function");
    await expect(
      write.noteWallet?.(`0x${"bb".repeat(20)}`)
    ).resolves.toBeUndefined();
  });

  it("returns it even when the network's RPC cannot be set up", async () => {
    vi.mocked(rpc.evm).mockRejectedValueOnce(new Error("chain disabled"));
    const replay = vi.fn(async () => LANDED);
    bundleStub.replay = replay;
    expect(await writeContractCore(bundleInput)).toEqual(LANDED);
    const [write] = replay.mock.calls[0] as unknown as [
      { rpcManager: { executeWithFailover: () => Promise<unknown> } },
    ];
    await expect(write.rpcManager.executeWithFailover()).rejects.toThrow();
  });

  it("goes on as a first attempt when it sent none, and only a workflow's bundle step asks", async () => {
    const prepare = vi.fn(async () => ({
      ok: false,
      failure: { success: false, error: "not enabled" },
    }));
    bundleStub.prepare = prepare;
    const replay = vi.fn(async () => undefined);
    bundleStub.replay = replay;
    expect(await writeContractCore(bundleInput)).toMatchObject({
      error: "not enabled",
    });
    expect(prepare).toHaveBeenCalled();
    replay.mockClear();
    await writeContractCore({
      ...bundleInput,
      _context: { organizationId: "org-1" },
    });
    expect(replay).not.toHaveBeenCalled();
  });
});

describe("writeContractCore simulateAt next-block", () => {
  const SIMULATION = {
    mode: "next-block",
    baseBlock: 100,
    assumedBlockNumber: 101,
    assumedTimestamp: 1_000_012,
    rpcMethod: "eth_estimateGas+blockOverrides",
  };
  const baseInput = {
    contractAddress: "0x1234567890123456789012345678901234567890",
    network: "16602",
    abi: VALID_ABI,
    abiFunction: "transfer",
    _context: { organizationId: "org-1" },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecuteContractCall.mockResolvedValue({
      hash: "0xhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
      simulation: SIMULATION,
    });
  });

  it("asks the adapter to simulate as of the next block and reports it", async () => {
    const result = await writeContractCore({
      ...baseInput,
      simulateAt: "next-block",
      simulateTimestampOffsetSec: "12",
    });

    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      simulation?: unknown;
    };
    expect(optionsArg.simulation).toEqual({ timestampOffsetSec: 12 });
    expect(result).toMatchObject({ success: true, simulation: SIMULATION });
  });

  it("passes a Block-triggered run's trigger block to the adapter", async () => {
    const triggerBlock = {
      chainId: 16_602,
      number: 101,
    };
    await writeContractCore({
      ...baseInput,
      simulateAt: "next-block",
      _context: { organizationId: "org-1", triggerBlock },
    });

    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      simulation?: unknown;
    };
    expect(optionsArg.simulation).toEqual({ triggerBlock });
  });

  it("passes no simulation option by default", async () => {
    mockExecuteContractCall.mockResolvedValue({
      hash: "0xhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
    });

    const result = await writeContractCore(baseInput);

    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      simulation?: unknown;
    };
    expect(optionsArg.simulation).toBeUndefined();
    expect(result).not.toHaveProperty("simulation");
  });

  it("forwards the option to Safe-routed sends", async () => {
    vi.mocked(resolveSignerForNode).mockResolvedValueOnce({
      kind: "safe",
      safeAddress: "0xsafe",
      ownerAddress: "0xowner",
    } as Awaited<ReturnType<typeof resolveSignerForNode>>);
    vi.mocked(executeContractCallAsSafe).mockResolvedValueOnce({
      hash: "0xhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
      blockNumber: 1,
    });

    await writeContractCore({ ...baseInput, simulateAt: "next-block" });

    const options = vi.mocked(executeContractCallAsSafe).mock.calls[0]?.[3];
    expect(options?.simulation).toEqual({});
  });

  it("forwards the option to Safe-role sends", async () => {
    vi.mocked(resolveSignerForNode).mockResolvedValueOnce({
      kind: "safe-role",
      safeAddress: "0xsafe",
      delegateAddress: "0xdelegate",
      rolesModifierAddress: "0xmodifier",
      roleKey: "0xrole",
    } as Awaited<ReturnType<typeof resolveSignerForNode>>);
    vi.mocked(executeContractCallAsRole).mockResolvedValueOnce({
      hash: "0xhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
      blockNumber: 1,
    });

    await writeContractCore({ ...baseInput, simulateAt: "next-block" });

    const options = vi.mocked(executeContractCallAsRole).mock.calls[0]?.[3];
    expect(options?.simulation).toEqual({});
  });

  it("selects the relay from sendMode alone", async () => {
    await writeContractCore({ ...baseInput, sendMode: "private-relay" });

    expect(vi.mocked(rpc.evm).mock.calls[0]?.[2]).toMatchObject({
      privateMempool: { strict: true },
    });
  });

  it("asks for the relay only where there is one for an old non-boolean flag", async () => {
    await writeContractCore({
      ...baseInput,
      usePrivateMempool: "false" as unknown as boolean,
    });
    expect(vi.mocked(rpc.evm).mock.calls[0]?.[2]).toMatchObject({
      privateMempool: { strict: true },
    });
  });

  it("refuses an unknown sendMode as a user error before any RPC", async () => {
    vi.mocked(rpc.evm).mockClear();
    const result = await writeContractCore({
      ...baseInput,
      sendMode: "Private-Relay",
    });
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
    });
    expect(vi.mocked(rpc.evm)).not.toHaveBeenCalled();
  });

  it("refuses a bundle unless the caller is the Write Contract step (a protocol write), before any RPC", async () => {
    vi.mocked(rpc.evm).mockClear();
    const result = await writeContractCore({
      ...baseInput,
      sendMode: "bundle",
    });
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      error: expect.stringContaining(
        "bundles are only available on Write Contract steps"
      ),
    });
    expect(vi.mocked(rpc.evm)).not.toHaveBeenCalled();
  });

  it("looks up block builders for a next-block send and reports the broadcast", async () => {
    const builderRpcUrls = { titan: "https://titan.example" };
    const broadcast = {
      broadcastAt: "2026-11-25T17:42:05.000Z",
      via: "primary",
      builders: [{ name: "titan", accepted: true }],
    };
    mockGetChainBuilderRpcUrls.mockResolvedValueOnce(builderRpcUrls);
    mockExecuteContractCall.mockResolvedValueOnce({
      hash: "0xhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
      simulation: SIMULATION,
      broadcast,
    });

    const result = await writeContractCore({
      ...baseInput,
      simulateAt: "next-block",
    });

    expect(mockGetChainBuilderRpcUrls).toHaveBeenCalledWith(
      expect.objectContaining({
        chain: expect.objectContaining({ chainId: 1 }),
      })
    );
    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      builderRpcUrls?: unknown;
    };
    expect(optionsArg.builderRpcUrls).toEqual(builderRpcUrls);
    expect(result).toMatchObject({ success: true, broadcast });
  });

  it("does not look up block builders without next-block simulation", async () => {
    await writeContractCore(baseInput);

    expect(mockGetChainBuilderRpcUrls).not.toHaveBeenCalled();
  });

  it("keeps a private-mempool send off the block builders", async () => {
    await writeContractCore({
      ...baseInput,
      usePrivateMempool: true,
      simulateAt: "next-block",
    });

    expect(mockGetChainBuilderRpcUrls).not.toHaveBeenCalled();
  });

  it("simulates on the private-mempool relay, the same RPC that sends", async () => {
    await writeContractCore({
      ...baseInput,
      usePrivateMempool: true,
      simulateAt: "next-block",
    });

    expect(vi.mocked(rpc.evm)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(rpc.evm).mock.calls[0]?.[2]).toEqual({
      purpose: RpcPurpose.WRITE,
      privateMempool: { strict: true },
    });
    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      rpcManager?: unknown;
      simulation?: unknown;
    };
    expect(optionsArg.simulation).toEqual({});
  });

  it("refuses an invalid offset before resolving anything", async () => {
    const result = await writeContractCore({
      ...baseInput,
      simulateAt: "next-block",
      simulateTimestampOffsetSec: "0",
    });

    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    });
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("ignores a stale Simulate at on a bundle step and passes the trigger block to the bundle send", async () => {
    const triggerBlock = { chainId: 16_602, number: 101 };
    const write = vi.fn(async () => ({ success: true }));
    bundleStub.prepare = async () => ({ ok: true, route: {} });
    bundleStub.write = write;
    try {
      const result = await writeContractCore({
        ...baseInput,
        sendMode: "bundle",
        allowBundle: true,
        // An offset that fails a normal step's check.
        simulateAt: "next-block",
        simulateTimestampOffsetSec: "0",
        _context: { organizationId: "org-1", triggerBlock },
      });
      expect(result).toEqual({ success: true });
      expect(write).toHaveBeenCalledWith(
        expect.objectContaining({ triggerBlock })
      );
    } finally {
      bundleStub.prepare = undefined;
      bundleStub.write = undefined;
    }
  });

  it("recognises the unsupported error from another module copy", async () => {
    // Not an instance of this test's class: what a second bundle would throw.
    mockExecuteContractCall.mockRejectedValueOnce(
      Object.assign(new Error("Next-block simulation is not supported"), {
        name: "NextBlockSimulationUnsupportedError",
        nonRetryable: true,
      })
    );

    const result = await writeContractCore({
      ...baseInput,
      simulateAt: "next-block",
    });

    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    });
    expect(applyFailOnError(result, false).success).toBe(false);
  });

  it("fails an unsupported RPC as a user error that never broadcast", async () => {
    mockExecuteContractCall.mockRejectedValueOnce(
      new NextBlockSimulationUnsupportedError(
        "eth_call ignored the block overrides"
      )
    );

    const result = await writeContractCore({
      ...baseInput,
      simulateAt: "next-block",
    });

    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
      error: expect.stringContaining("ignored the block overrides"),
    });
    expect(applyFailOnError(result, false).success).toBe(false);
    expect(vi.mocked(logUserError)).toHaveBeenCalledWith(
      "configuration",
      "[Next-Block Simulation] Not supported by the network's RPC",
      expect.any(NextBlockSimulationUnsupportedError),
      { plugin_name: "web3", action_name: "write-contract" }
    );
  });

  it("names the assumed block on a next-block revert", async () => {
    const revert = Object.assign(new Error("execution reverted"), {
      nextBlockSimulation: SIMULATION,
    });
    mockExecuteContractCall.mockRejectedValueOnce(revert);

    const result = await writeContractCore({
      ...baseInput,
      simulateAt: "next-block",
    });

    expect(result).toMatchObject({
      success: false,
      error:
        "contract error (simulated as of next block 101, timestamp 1000012)",
      simulation: SIMULATION,
    });
    expect(applyFailOnError(result, false)).toMatchObject({
      success: true,
      simulation: SIMULATION,
    });
  });

  it("reports a failed next-block check as not sent", async () => {
    // A temporary RPC error from the check, after retries and failover.
    const checkFailed = Object.assign(new Error("header not found"), {
      nextBlockCheckFailed: true,
    });
    mockExecuteContractCall.mockRejectedValueOnce(checkFailed);

    const result = await writeContractCore({
      ...baseInput,
      simulateAt: "next-block",
    });

    expect(result).toMatchObject({ success: false, broadcastAttempted: false });
  });

  it("keeps a failure after the check as possibly sent", async () => {
    mockExecuteContractCall.mockRejectedValueOnce(new Error("socket hang up"));

    const result = await writeContractCore({
      ...baseInput,
      simulateAt: "next-block",
    });

    expect(result).toMatchObject({ success: false, broadcastAttempted: true });
  });
});

describe("writeContractCore RPC resolution failure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
  });

  // This branch previously omitted errorClass, which made applyFailOnError
  // treat an RPC misconfiguration as a softenable execution failure instead
  // of the SYSTEM-classified config problem it is.
  it("classifies an RPC resolution failure as SYSTEM so it is exempt from failOnError softening", async () => {
    vi.mocked(rpc.evm).mockRejectedValueOnce(
      new Error("no RPC providers configured for chain 1")
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorClass).toBe(ExecutionErrorType.SYSTEM);
    }
  });

  it("fails a route the organization's RPC settings rule out as a user error", async () => {
    vi.mocked(rpc.evm).mockRejectedValueOnce(
      new RpcRouteError(RpcRouteErrorCode.NOT_COVERED, 1)
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorClass).toBe(ExecutionErrorType.USER);
      expect(result.error).toBe(
        new RpcRouteError(RpcRouteErrorCode.NOT_COVERED, 1).message
      );
    }
  });

  it("forwards the relay's fault domain when the private-mempool endpoint never answered", async () => {
    vi.mocked(rpc.evm).mockResolvedValueOnce({
      manager: {
        hasPrivateRelayPrimary: () => true,
        assertPrivateRelayChain: vi.fn().mockResolvedValue(undefined),
        resolveActiveRpcUrl: vi
          .fn()
          .mockRejectedValue(
            new RpcRelayTransportError(
              "RPC failed on primary endpoint: timeout"
            )
          ),
      },
      route: {
        chain: { chainId: 1, name: "Ethereum" },
        primary: { role: "private" },
        ownRpcOnly: false,
      },
    } as unknown as Awaited<ReturnType<typeof rpc.evm>>);

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      usePrivateMempool: true,
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorClass).toBe(ExecutionErrorType.EXTERNAL);
    }
  });

  it("classifies a missing private relay as a USER error", async () => {
    vi.mocked(rpc.evm).mockRejectedValueOnce(
      new PrivateRelayUnavailableError("no relay")
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      sendMode: "private-relay",
      _context: { organizationId: "org-1" },
    });

    expect(result).toMatchObject({
      success: false,
      error: "no relay",
      errorClass: ExecutionErrorType.USER,
    });
  });
});

describe("writeContractCore Web3 Connection resolution failure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
  });

  const input = {
    contractAddress: "0x1234567890123456789012345678901234567890",
    network: "ethereum",
    abi: VALID_ABI,
    abiFunction: "transfer",
    web3Connection: "safe:gone",
    _context: { organizationId: "org-1" },
  };

  it("hard-fails a picked sender the run cannot use, even with failOnError off", async () => {
    vi.mocked(resolveSignerForNode).mockRejectedValueOnce(
      new Error("web3Connection refers to unknown Safe 'gone'")
    );

    const result = applyFailOnError(await writeContractCore(input), false);

    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
    });
  });

  it("hard-fails a resolver fault as SYSTEM, even with failOnError off", async () => {
    vi.mocked(resolveSignerForNode).mockRejectedValueOnce(
      new Error("connection terminated")
    );

    const result = applyFailOnError(await writeContractCore(input), false);

    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.SYSTEM,
    });
  });
});

describe("writeContractCore broadcast with an unreadable receipt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
  });

  it("classifies the send as SYSTEM so failOnError cannot soften it", async () => {
    mockExecuteContractCall.mockRejectedValueOnce(
      new OnChainPendingError({
        message: "Transaction sent but receipt not available",
        transactionHash: "0xpending",
      })
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.transactionHash).toBe("0xpending");
      expect(result.transactionLink).toBe("https://etherscan.io/tx/0xhash");
      expect(mockGetTransactionUrl).toHaveBeenCalledWith("0xpending");
      expect(result.errorClass).toBe(ExecutionErrorType.SYSTEM);
    }

    // Without a class, applyFailOnError reports the step as a success while
    // the transaction may still mine: the node continues as though the write
    // never happened, and the operator never learns otherwise.
    const softened = applyFailOnError(result, false);
    expect(softened.success).toBe(false);
    expect(softened).toEqual(result);
  });

  it("keeps a relay-determined class rather than overwriting it with SYSTEM", async () => {
    mockExecuteContractCall.mockRejectedValueOnce(
      new RpcRelayTransportError("RPC failed on primary endpoint: timeout")
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorClass).toBe(ExecutionErrorType.EXTERNAL);
    }
  });

  it("leaves an ordinary send failure unclassified and softenable", async () => {
    mockExecuteContractCall.mockRejectedValueOnce(new Error("nonce too low"));

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorClass).toBeUndefined();
    }
    expect(applyFailOnError(result, false).success).toBe(true);
  });

  it("retains the receipt hash when post-broadcast explorer decoration fails", async () => {
    mockGetTransactionUrl.mockRejectedValueOnce(
      new Error("explorer lookup unavailable")
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.transactionHash).toBe("0xhash");
      expect(result.broadcastAttempted).toBe(true);
    }
  });
});

describe("writeContractCore sponsored-relay failure link", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
    mockIsGasSponsorshipEnabled.mockReturnValue(false);
    mockExecuteSponsoredContractTransaction.mockResolvedValue(null);
    mockResolveSponsoredSendError.mockReturnValue({ fallback: true });
    mockFindExplorerConfig.mockResolvedValue(null);
  });

  it("sets transactionLink from explorerConfigs when the sponsored send fails with a hash", async () => {
    mockIsGasSponsorshipEnabled.mockReturnValue(true);
    mockExecuteSponsoredContractTransaction.mockRejectedValueOnce(
      new Error("sponsored send reverted")
    );
    mockResolveSponsoredSendError.mockReturnValue({
      fallback: false,
      error: "sponsored send reverted",
      transactionHash: "0xsponsored",
      errorClass: ExecutionErrorType.EXTERNAL,
    });
    mockFindExplorerConfig.mockResolvedValueOnce({ chainId: 1 });
    mockExplorerGetTransactionUrl.mockReturnValue(
      "https://etherscan.io/tx/0xsponsored"
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.transactionHash).toBe("0xsponsored");
      expect(result.transactionLink).toBe(
        "https://etherscan.io/tx/0xsponsored"
      );
      expect(result.sponsored).toBe(true);
      expect(result.errorClass).toBe(ExecutionErrorType.EXTERNAL);
    }
    expect(mockExplorerGetTransactionUrl).toHaveBeenCalledWith(
      { chainId: 1 },
      "0xsponsored"
    );
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });
});

describe("writeContractCore Sponsor gas toggle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
    mockIsGasSponsorshipEnabled.mockReturnValue(true);
    mockExecuteSponsoredContractTransaction.mockResolvedValue({
      transactionHash: "0xsponsored",
      gasUsed: "21000",
      gasUsedUnits: "21000",
      effectiveGasPrice: "1000000000",
    });
    mockResolveSponsoredSendError.mockReturnValue({ fallback: true });
    mockFindExplorerConfig.mockResolvedValue(null);
    mockExecuteContractCall.mockResolvedValue({
      hash: "0xhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
    });
  });

  // clearAllMocks keeps implementations, so the sponsored success set up here
  // would follow the suite into every later describe.
  afterEach(() => {
    mockIsGasSponsorshipEnabled.mockReturnValue(false);
    mockExecuteSponsoredContractTransaction.mockResolvedValue(null);
  });

  it("ends the step on a pre-sign refusal: nothing sponsored, nothing signed", async () => {
    // ethers is mocked here; this Interface can be constructed.
    const { ethers } = await import("ethers");
    class DeclaredInterface {
      fragments = [];
    }
    const original = vi.mocked(ethers.Interface).getMockImplementation();
    vi.mocked(ethers.Interface).mockImplementation(DeclaredInterface as never);
    onTestFinished(() => {
      vi.mocked(ethers.Interface).mockImplementation(original as never);
    });
    // The getOrganizationWalletAddress mock's answer.
    const WALLET = "0xwalletaddress1234567890123456789012345678";
    mockRefuseSponsoredSpend.mockResolvedValueOnce({
      success: false,
      error: "Contract call failed: Error(nope)",
      rejection: { kind: "string-revert", reason: "nope" },
      broadcastAttempted: false,
    });
    const recipient = "0x1111111111111111111111111111111111111111";

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      functionArgs: JSON.stringify([recipient, "5"]),
      _context: { organizationId: "org-1" },
    });

    expect(result).toEqual({
      success: false,
      error: "Contract call failed: Error(nope)",
      rejection: { kind: "string-revert", reason: "nope" },
      broadcastAttempted: false,
    });
    expect(mockExecuteSponsoredContractTransaction).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
    const [, spend, context] = mockRefuseSponsoredSpend.mock.calls[0] ?? [];
    expect(spend).toEqual({
      chainId: 1,
      from: WALLET,
      to: "0x1234567890123456789012345678901234567890",
      data: encodeFunctionData({
        abi: JSON.parse(VALID_ABI),
        functionName: "transfer",
        args: [recipient, "5"],
      }),
      valueWei: BigInt(0),
      token: null,
    });
    expect(context).toMatchObject({
      actionName: "write-contract",
      revertPrefix: "Contract call failed",
    });
    // The contract's own interface types the revert; with no extra error
    // ABIs the wording uses the same one.
    expect(context.contractInterface).toMatchObject({ fragments: [] });
    expect(context.wordingInterface).toBe(context.contractInterface);
    const [manager] = mockRefuseSponsoredSpend.mock.calls[0] ?? [];
    expect(manager).toBe(mockRpcManager);
  });

  it("adds the caller's error ABIs to the wording only, not to the typing", async () => {
    const merged = { merged: true };
    mockBuildErrorDecodeInterface.mockReturnValueOnce(merged);

    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      functionArgs: JSON.stringify([
        "0x1111111111111111111111111111111111111111",
        "5",
      ]),
      errorAbis: ["error Paused()"],
      _context: { organizationId: "org-1" },
    });

    const [, , context] = mockRefuseSponsoredSpend.mock.calls[0] ?? [];
    expect(mockBuildErrorDecodeInterface).toHaveBeenCalledWith(
      context.contractInterface,
      ["error Paused()"]
    );
    expect(context.wordingInterface).toBe(merged);
    expect(context.contractInterface).not.toBe(merged);
  });

  it("skips the check, and lets the sponsored send report, when the call cannot be encoded", async () => {
    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      functionArgs: JSON.stringify(["not-an-address", "5"]),
      _context: { organizationId: "org-1" },
    });

    expect(mockRefuseSponsoredSpend).not.toHaveBeenCalled();
    expect(mockExecuteSponsoredContractTransaction).toHaveBeenCalledTimes(1);
  });

  it("checks a payable call with the value it sends", async () => {
    const { ethers } = await import("ethers");
    vi.mocked(ethers.parseEther).mockReturnValueOnce(
      BigInt("500000000000000000")
    );
    mockRefuseSponsoredSpend.mockResolvedValueOnce({
      success: false,
      error: "Insufficient ETH balance",
      broadcastAttempted: false,
    });

    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: JSON.stringify([
        {
          type: "function",
          name: "deposit",
          inputs: [],
          outputs: [],
          stateMutability: "payable",
        },
      ]),
      abiFunction: "deposit",
      ethValue: "0.5",
      _context: { organizationId: "org-1" },
    });

    expect(mockRefuseSponsoredSpend.mock.calls[0]?.[1]).toMatchObject({
      valueWei: BigInt("500000000000000000"),
    });
  });

  it("takes the sponsored route when the toggle is unset", async () => {
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.sponsored).toBe(true);
      expect(result.transactionHash).toBe("0xsponsored");
    }
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("signs directly and spends no sponsorship credit when the toggle is off", async () => {
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      sponsorGas: false,
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.transactionHash).toBe("0xhash");
    }
    expect(mockExecuteSponsoredContractTransaction).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).toHaveBeenCalled();
  });

  it("signs directly when the node simulates at the next block", async () => {
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      simulateAt: "next-block",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    expect(mockExecuteSponsoredContractTransaction).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).toHaveBeenCalled();
  });

  it("signs directly when the node sets its own priority fee", async () => {
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      priorityFeeGwei: "3",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    expect(mockExecuteSponsoredContractTransaction).not.toHaveBeenCalled();
    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      gasOverrides: { priorityFeeOverride?: bigint };
    };
    expect(optionsArg.gasOverrides.priorityFeeOverride).toBe(BigInt(3e9));
  });

  it("signs directly when the node sets a max fee", async () => {
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      maxFeeGwei: "80",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    expect(mockExecuteSponsoredContractTransaction).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).toHaveBeenCalled();
  });

  it('reads the "false" string the editor may persist as off', async () => {
    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      sponsorGas: "false" as unknown as boolean,
      _context: { organizationId: "org-1" },
    });

    expect(mockExecuteSponsoredContractTransaction).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).toHaveBeenCalled();
  });

  it("sponsors a workflow node whose fees the editor locks", async () => {
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      priorityFeeGwei: "3",
      maxFeeGwei: "50",
      ignoreLockedFees: true,
      _context: { organizationId: "org-1" },
    });

    expect(result.success && result.sponsored).toBe(true);
    expect(mockMaxFeeBelowBaseFeeError).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("pays at the network default when a locked-fee node falls back", async () => {
    mockExecuteSponsoredContractTransaction.mockResolvedValue(null);

    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      priorityFeeGwei: "3",
      ignoreLockedFees: true,
      _context: { organizationId: "org-1" },
    });

    expect(mockExecuteSponsoredContractTransaction).toHaveBeenCalled();
    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      gasOverrides: { priorityFeeOverride?: bigint; maxFeeOverride?: bigint };
    };
    expect(optionsArg.gasOverrides.priorityFeeOverride).toBeUndefined();
    expect(optionsArg.gasOverrides.maxFeeOverride).toBeUndefined();
  });

  it("keeps a workflow node's fee when Sponsor gas is off", async () => {
    await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      priorityFeeGwei: "3",
      sponsorGas: false,
      ignoreLockedFees: true,
      _context: { organizationId: "org-1" },
    });

    expect(mockExecuteSponsoredContractTransaction).not.toHaveBeenCalled();
    const optionsArg = mockExecuteContractCall.mock.calls[0]?.[3] as {
      gasOverrides: { priorityFeeOverride?: bigint };
    };
    expect(optionsArg.gasOverrides.priorityFeeOverride).toBe(BigInt(3e9));
  });
});

describe("writeContractCore functionArgs shape (#2359)", () => {
  const SHAPE_ABI = JSON.stringify([
    {
      type: "function",
      name: "transfer",
      stateMutability: "nonpayable",
      inputs: [
        { name: "to", type: "address" },
        { name: "amount", type: "uint256" },
      ],
      outputs: [{ name: "", type: "bool" }],
    },
    {
      type: "function",
      name: "pause",
      stateMutability: "nonpayable",
      inputs: [],
      outputs: [],
    },
  ]);

  const sendSucceeds = () => {
    mockExecuteContractCall.mockResolvedValue({
      hash: "0xhash",
      gasUsed: BigInt(21_000),
      effectiveGasPrice: BigInt(1_000_000_000),
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    sendSucceeds();
  });

  it("takes a native array instead of throwing past the softener", async () => {
    // The executor renders templates inside arrays, so a config authored over
    // MCP reaches this step as an array rather than the JSON string the visual
    // builder sends. The shape test used to sit in the condition guarding the
    // try - `functionArgs && functionArgs.trim() !== ""` - so an array threw a
    // TypeError from the condition itself. writeContractCore is awaited inside
    // applyWriteFailOnError, so that rejection escaped the softener and
    // failOnError: false could not turn it into a step result. On a path that
    // broadcasts a transaction.
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: SHAPE_ABI,
      abiFunction: "transfer",
      functionArgs: [
        "0x1111111111111111111111111111111111111111",
        "1000",
      ] as unknown as string,
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    expect(mockExecuteContractCall).toHaveBeenCalled();
    const sent = mockExecuteContractCall.mock.calls[0]?.[1] as {
      args: unknown[];
    };
    expect(sent.args).toEqual([
      "0x1111111111111111111111111111111111111111",
      "1000",
    ]);
  });

  it("sends inner arrays given as JSON text as arrays, fixed-size ones too", async () => {
    // The array editor stores each inner array as JSON text; coerceArgsForAbi
    // parses it, so Write Contract sends an array where it used to refuse the
    // text with "expected array".
    const real = await vi.importActual<typeof import("@/lib/abi/struct-args")>(
      "@/lib/abi/struct-args"
    );
    const { coerceArgsForAbi, reshapeArgsForAbi } = await import(
      "@/lib/abi/struct-args"
    );
    vi.mocked(reshapeArgsForAbi).mockImplementationOnce(real.reshapeArgsForAbi);
    vi.mocked(coerceArgsForAbi).mockImplementationOnce(real.coerceArgsForAbi);
    sendSucceeds();
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: JSON.stringify([
        {
          type: "function",
          name: "setLists",
          stateMutability: "nonpayable",
          inputs: [
            { name: "rows", type: "uint256[][]" },
            { name: "pair", type: "uint256[2]" },
          ],
          outputs: [],
        },
      ]),
      abiFunction: "setLists",
      functionArgs: JSON.stringify([["[1,2]", "[3]"], "[4,5]"]),
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(true);
    const sent = mockExecuteContractCall.mock.calls[0]?.[1] as {
      args: unknown[];
    };
    expect(sent.args).toEqual([
      [[1, 2], [3]],
      [4, 5],
    ]);
  });

  it("still refuses text for an array argument that is not a JSON array", async () => {
    const real = await vi.importActual<typeof import("@/lib/abi/struct-args")>(
      "@/lib/abi/struct-args"
    );
    const { coerceArgsForAbi, reshapeArgsForAbi } = await import(
      "@/lib/abi/struct-args"
    );
    vi.mocked(reshapeArgsForAbi).mockImplementationOnce(real.reshapeArgsForAbi);
    vi.mocked(coerceArgsForAbi).mockImplementationOnce(real.coerceArgsForAbi);
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: JSON.stringify([
        {
          type: "function",
          name: "sum",
          stateMutability: "nonpayable",
          inputs: [{ name: "ids", type: "uint256[]" }],
          outputs: [],
        },
      ]),
      abiFunction: "sum",
      functionArgs: JSON.stringify(["1,2"]),
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("expected array for uint256[]");
    }
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("reads null, 0 and false as no arguments rather than a parse error", async () => {
    for (const absent of [null, 0, false, "", "   "]) {
      vi.clearAllMocks();
      sendSucceeds();
      const result = await writeContractCore({
        contractAddress: "0x1234567890123456789012345678901234567890",
        network: "16602",
        abi: SHAPE_ABI,
        abiFunction: "pause",
        functionArgs: absent as unknown as string,
        _context: { organizationId: "org-1" },
      });
      expect([String(absent), result.success]).toEqual([String(absent), true]);
      const sent = mockExecuteContractCall.mock.calls[0]?.[1] as {
        args: unknown[];
      };
      expect(sent.args).toEqual([]);
    }
  });

  it("still rejects a JSON object as a user error", async () => {
    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "16602",
      abi: SHAPE_ABI,
      abiFunction: "pause",
      functionArgs: '{"to":"0x1"}',
      _context: { organizationId: "org-1" },
    });
    expect(result).toMatchObject({ success: false, errorClass: "user" });
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });
});

describe("writeContractCore Gas Limit too low", () => {
  const input = {
    contractAddress: "0x1234567890123456789012345678901234567890",
    network: "ethereum",
    abi: VALID_ABI,
    abiFunction: "transfer",
    _context: { organizationId: "org-1" },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
  });

  it.each([
    ["Latest", () => new GasLimitTooLowError(BigInt(20_000), {})],
    [
      "Next block",
      () =>
        tagNextBlockSimulation(
          new GasLimitTooLowError(BigInt(20_000), { needs: BigInt(43_000) }),
          {
            mode: "next-block",
            baseBlock: 100,
            assumedBlockNumber: 101,
            assumedTimestamp: 1_000_012,
            timestampOffsetSec: 12,
            rpcMethod: "eth_estimateGas+blockOverrides",
          }
        ),
    ],
  ])(
    "reports nothing sent (%s), so the idempotency key is released",
    async (_mode, makeError) => {
      mockExecuteContractCall.mockRejectedValueOnce(makeError());

      const result = await writeContractCore(input);

      expect(result).toMatchObject({
        success: false,
        broadcastAttempted: false,
      });
      expect("route" in result).toBe(false);
    }
  );
});

describe("writeContractCore broadcastAttempted evidence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
  });

  it("reports broadcastAttempted: false for a tagged pre-broadcast connection refusal", async () => {
    // The marker is applied by submitSignedTransactionWithFailover at the
    // broadcast boundary, where provenance is known. This is the evidence
    // that lets the disposition layer release the key: nothing was sent.
    mockExecuteContractCall.mockRejectedValueOnce(
      new PreBroadcastNetworkError(
        "RPC failed on both endpoints. Primary: ECONNREFUSED. Fallback: ECONNREFUSED",
        new Error("ECONNREFUSED")
      )
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.broadcastAttempted).toBe(false);
      expect(result.transactionHash).toBeUndefined();
    }
  });

  it("keeps a wallet every endpoint refused for funds a user failure with nothing sent", async () => {
    mockExecuteContractCall.mockRejectedValueOnce(
      new PreBroadcastNetworkError(
        "RPC failed on both endpoints. Primary: insufficient funds for intrinsic transaction cost (code=INSUFFICIENT_FUNDS). Fallback: insufficient funds for intrinsic transaction cost (code=INSUFFICIENT_FUNDS)",
        new Error("insufficient funds")
      )
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result).toMatchObject({ success: false, broadcastAttempted: false });
    if (!result.success) {
      expect(result.errorClass).toBeUndefined();
      expect(result.transactionHash).toBeUndefined();
    }
  });

  it("reports broadcastAttempted: true for a generic send failure", async () => {
    mockExecuteContractCall.mockRejectedValueOnce(new Error("boom"));

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.broadcastAttempted).toBe(true);
    }
  });

  it("fails closed on an untagged error whose text matches a connection refusal", async () => {
    // The blocker regression: an ECONNREFUSED rendered by executeWithFailover
    // for the post-broadcast receipt poll or the nonce bookkeeping insert is
    // text-identical to a refused send. Without the tag, the core must NOT
    // read it as "nothing was sent" -- the transaction may be in the mempool.
    mockExecuteContractCall.mockRejectedValueOnce(
      new Error(
        "RPC failed on both endpoints. Primary: ECONNREFUSED. Fallback: ECONNREFUSED"
      )
    );

    const result = await writeContractCore({
      contractAddress: "0x1234567890123456789012345678901234567890",
      network: "ethereum",
      abi: VALID_ABI,
      abiFunction: "transfer",
      _context: { organizationId: "org-1" },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.broadcastAttempted).toBe(true);
    }
  });
});

describe("writeContractCore payerParam (#2470)", () => {
  const PAYER_ABI = JSON.stringify([
    {
      type: "function",
      name: "send",
      stateMutability: "payable",
      inputs: [
        { name: "a", type: "uint256" },
        { name: "refundAddress", type: "address" },
      ],
      outputs: [],
    },
  ]);
  const PLACEHOLDER = "0x0000000000000000000000000000000000000000";
  const SAFE_ADDRESS = "0x9999999999999999999999999999999999999999";
  // Matches the getOrganizationWalletAddress mock above.
  const ORG_WALLET = "0xwalletaddress1234567890123456789012345678";
  const OUTSIDE_PAYER = "0x2222222222222222222222222222222222222222";
  const RECIPIENT = "0x3333333333333333333333333333333333333333";
  const USDS_CONTRACT = "0xdC035D45d973E3EC169d2276DDab16f1e407384F";
  // 1,000 USDS at 18 decimals, ten times the 100 USD ceiling.
  const OVER_CAP_USDS = "1000000000000000000000";
  const TRANSFER_FROM_ABI = JSON.stringify([
    {
      type: "function",
      name: "transferFrom",
      stateMutability: "nonpayable",
      inputs: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "amount", type: "uint256" },
      ],
      outputs: [],
    },
  ]);
  const RECEIPT = {
    hash: "0xhash",
    gasUsed: BigInt(21_000),
    effectiveGasPrice: BigInt(1_000_000_000),
    blockNumber: 1,
  };

  const baseInput = {
    contractAddress: "0x1234567890123456789012345678901234567890",
    network: "ethereum",
    abi: PAYER_ABI,
    abiFunction: "send",
    functionArgs: JSON.stringify(["1", PLACEHOLDER]),
    _context: { organizationId: "org-1" },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
    stablecoinCeilingArgsAtCall = undefined;
    mockExecuteContractCall.mockResolvedValue(RECEIPT);
    vi.mocked(executeContractCallAsSafe).mockResolvedValue(RECEIPT);
    vi.mocked(executeContractCallAsRole).mockResolvedValue(RECEIPT);
    vi.mocked(resolveSignerForNode).mockResolvedValue({
      kind: "eoa",
      ownerAddress: "0xwalletaddress",
    });
  });

  it("sets the payer argument to the org wallet in eoa mode", async () => {
    const result = await writeContractCore({
      ...baseInput,
      payerParam: "refundAddress",
    });

    expect(result.success).toBe(true);
    const sent = mockExecuteContractCall.mock.calls[0]?.[1] as {
      args: unknown[];
    };
    expect(sent.args).toEqual(["1", ORG_WALLET]);
  });

  it("sets the payer argument to the Safe in safe mode", async () => {
    vi.mocked(resolveSignerForNode).mockResolvedValue({
      kind: "safe",
      ownerAddress: "0xwalletaddress",
      safeAddress: SAFE_ADDRESS,
      safeWalletId: "safe-1",
    });

    const result = await writeContractCore({
      ...baseInput,
      payerParam: "refundAddress",
    });

    expect(result.success).toBe(true);
    const sent = vi.mocked(executeContractCallAsSafe).mock.calls[0]?.[1] as {
      args: unknown[];
    };
    expect(sent.args).toEqual(["1", SAFE_ADDRESS]);
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("applies the node's priority fee and max fee to a Safe send", async () => {
    vi.mocked(resolveSignerForNode).mockResolvedValue({
      kind: "safe",
      ownerAddress: "0xwalletaddress",
      safeAddress: SAFE_ADDRESS,
      safeWalletId: "safe-1",
    });

    const result = await writeContractCore({
      ...baseInput,
      priorityFeeGwei: "2",
      maxFeeGwei: "40",
    });

    expect(result.success).toBe(true);
    const options = vi.mocked(executeContractCallAsSafe).mock.calls[0]?.[3];
    expect(options?.feeOverrides).toEqual({
      priorityFeeOverride: BigInt(2e9),
      maxFeeOverride: BigInt(40e9),
    });
  });

  it("sets the payer argument to the Safe in safe-role mode", async () => {
    vi.mocked(resolveSignerForNode).mockResolvedValue({
      kind: "safe-role",
      ownerAddress: "0xwalletaddress",
      safeAddress: SAFE_ADDRESS,
      safeWalletId: "safe-1",
      rolesModifierAddress: "0xrolesmodifier0000000000000000000000",
      roleKey: "0xrolekey",
      delegateAddress: "0xdelegate0000000000000000000000000000",
    });

    const result = await writeContractCore({
      ...baseInput,
      payerParam: "refundAddress",
    });

    expect(result.success).toBe(true);
    const sent = vi.mocked(executeContractCallAsRole).mock.calls[0]?.[1] as {
      args: unknown[];
    };
    expect(sent.args).toEqual(["1", SAFE_ADDRESS]);
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("moves the payer argument to the fallback wallet and checks the ceiling again", async () => {
    const BACKUP = "0x4444444444444444444444444444444444444444";
    fallbackSpy.walletForSpend.mockImplementationOnce(() =>
      Promise.resolve({
        ok: true,
        wallet: {
          id: "wallet-backup",
          address: BACKUP,
          turnkeySubOrgId: "sub-backup",
          isPrimary: false,
          source: "fallback",
        },
      })
    );

    const result = await writeContractCore({
      ...baseInput,
      payerParam: "refundAddress",
    });

    expect(result.success).toBe(true);
    const sent = mockExecuteContractCall.mock.calls[0]?.[1] as {
      args: unknown[];
    };
    expect(sent.args).toEqual(["1", BACKUP]);
    expect(stablecoinCeilingArgsAtCall).toEqual(["1", BACKUP]);
  });

  it("fails as the user's, before anything is signed, when both wallets are short", async () => {
    fallbackSpy.walletForSpend.mockImplementationOnce(() =>
      Promise.resolve({
        ok: false,
        code: "INSUFFICIENT_BALANCE",
        message: "Insufficient wallet balance: neither wallet can pay.",
      })
    );

    const result = await writeContractCore({
      ...baseInput,
      functionArgs: JSON.stringify(["1", RECIPIENT]),
    });

    expect(result).toMatchObject({
      success: false,
      error: "Insufficient wallet balance: neither wallet can pay.",
      errorClass: ExecutionErrorType.USER,
    });
    expect(initializeWalletSigner).not.toHaveBeenCalled();
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
  });

  it("gives the fallback check the step's own gas settings", async () => {
    vi.mocked(resolveGasLimitOverrides).mockReturnValueOnce({
      multiplierOverride: 3,
      gasLimitOverride: undefined,
    });
    await writeContractCore({
      ...baseInput,
      functionArgs: JSON.stringify(["1", RECIPIENT]),
      priorityFeeGwei: "2",
      maxFeeGwei: "40",
    });

    const input = fallbackSpy.walletForSpend.mock.calls[0]?.[0] as unknown as {
      need: () => Promise<{ gas?: Record<string, unknown> } | null>;
    };
    const need = await input.need();
    expect(need?.gas).toMatchObject({
      multiplierOverride: 3,
      priorityFeeOverride: BigInt(2e9),
      maxFeeOverride: BigInt(40e9),
    });
  });

  it("fails without broadcasting when payerParam is not an address argument", async () => {
    for (const bad of ["a", "notAParam"]) {
      vi.clearAllMocks();
      mockExecuteContractCall.mockResolvedValue(RECEIPT);
      vi.mocked(resolveSignerForNode).mockResolvedValue({
        kind: "eoa",
        ownerAddress: "0xwalletaddress",
      });

      const result = await writeContractCore({
        ...baseInput,
        payerParam: bad,
      });

      expect([bad, result.success]).toEqual([bad, false]);
      expect(mockExecuteContractCall).not.toHaveBeenCalled();
      expect(executeContractCallAsSafe).not.toHaveBeenCalled();
      expect(executeContractCallAsRole).not.toHaveBeenCalled();
    }
  });

  it("leaves args untouched when payerParam is absent", async () => {
    const result = await writeContractCore({ ...baseInput });

    expect(result.success).toBe(true);
    const sent = mockExecuteContractCall.mock.calls[0]?.[1] as {
      args: unknown[];
    };
    expect(sent.args).toEqual(["1", PLACEHOLDER]);
  });

  it("refuses an over-cap transferFrom whose payer argument the core rewrites", async () => {
    // The ceiling decides on the payer the broadcast carries, so a call that
    // names an outside address and hands the core payerParam is measured as
    // an org outflow and refused.
    registry.tokenRows = [
      {
        tokenAddress: USDS_CONTRACT,
        decimals: 18,
        symbol: "USDS",
        isStablecoin: true,
      },
    ];

    const result = await writeContractCore({
      ...baseInput,
      contractAddress: USDS_CONTRACT,
      abi: TRANSFER_FROM_ABI,
      abiFunction: "transferFrom",
      functionArgs: JSON.stringify([OUTSIDE_PAYER, RECIPIENT, OVER_CAP_USDS]),
      payerParam: "from",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("per-transaction limit");
    }
    expect(mockExecuteContractCall).not.toHaveBeenCalled();
    expect(executeContractCallAsSafe).not.toHaveBeenCalled();
    expect(executeContractCallAsRole).not.toHaveBeenCalled();
  });

  it("refuses the same call when the Safe pays for it", async () => {
    vi.mocked(resolveSignerForNode).mockResolvedValue({
      kind: "safe",
      ownerAddress: "0xwalletaddress",
      safeAddress: SAFE_ADDRESS,
      safeWalletId: "safe-1",
    });
    registry.tokenRows = [
      {
        tokenAddress: USDS_CONTRACT,
        decimals: 18,
        symbol: "USDS",
        isStablecoin: true,
      },
    ];
    registry.safeRows = [{ safeAddress: SAFE_ADDRESS }];

    const result = await writeContractCore({
      ...baseInput,
      contractAddress: USDS_CONTRACT,
      abi: TRANSFER_FROM_ABI,
      abiFunction: "transferFrom",
      functionArgs: JSON.stringify([OUTSIDE_PAYER, RECIPIENT, OVER_CAP_USDS]),
      payerParam: "from",
    });

    expect(result.success).toBe(false);
    expect(executeContractCallAsSafe).not.toHaveBeenCalled();
  });

  it("still allows an over-cap collection from a counterparty", async () => {
    // No payerParam, so the counterparty stays the payer and the pull payment
    // the ceiling exempts keeps working.
    registry.tokenRows = [
      {
        tokenAddress: USDS_CONTRACT,
        decimals: 18,
        symbol: "USDS",
        isStablecoin: true,
      },
    ];

    const result = await writeContractCore({
      ...baseInput,
      contractAddress: USDS_CONTRACT,
      abi: TRANSFER_FROM_ABI,
      abiFunction: "transferFrom",
      functionArgs: JSON.stringify([OUTSIDE_PAYER, RECIPIENT, OVER_CAP_USDS]),
    });

    expect(result.success).toBe(true);
    const sent = mockExecuteContractCall.mock.calls[0]?.[1] as {
      args: unknown[];
    };
    expect(sent.args).toEqual([OUTSIDE_PAYER, RECIPIENT, OVER_CAP_USDS]);
  });

  it("runs the stablecoin ceiling on the payer-written args, not the caller's", async () => {
    // The ceiling has to read the payer the broadcast carries, not the one
    // the caller supplied.
    const result = await writeContractCore({
      ...baseInput,
      abi: TRANSFER_FROM_ABI,
      abiFunction: "transferFrom",
      functionArgs: JSON.stringify([OUTSIDE_PAYER, RECIPIENT, "1000"]),
      payerParam: "from",
    });

    expect(result.success).toBe(true);
    // Snapshot taken at call time (see the module mock): a live reference to
    // args would read the rewritten value even on the old ordering.
    expect(stablecoinCeilingArgsAtCall?.[0]).toBe(ORG_WALLET);
    const sent = mockExecuteContractCall.mock.calls[0]?.[1] as {
      args: unknown[];
    };
    expect(sent.args).toEqual([ORG_WALLET, RECIPIENT, "1000"]);
  });
});

describe("writeContractCore route and included", () => {
  const RECEIPT = {
    hash: "0xhash",
    gasUsed: BigInt(21_000),
    effectiveGasPrice: BigInt(1_000_000_000),
    blockNumber: 1,
  };
  const input = {
    contractAddress: "0x1234567890123456789012345678901234567890",
    network: "ethereum",
    abi: VALID_ABI,
    abiFunction: "transfer",
    _context: { organizationId: "org-1" },
  };
  type Report = { route?: string; included?: boolean };

  // Stands in for the adapter / Safe helper filling the report as it sends.
  function sendsVia(route: string, included: boolean, failWith?: Error) {
    return (...args: unknown[]): Promise<typeof RECEIPT> => {
      const report = (args[3] as { sendReport: Report }).sendReport;
      report.route = route;
      report.included = included;
      return failWith ? Promise.reject(failWith) : Promise.resolve(RECEIPT);
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    capturedTxContext = null;
    registry.tokenRows = [];
    registry.safeRows = [];
    vi.mocked(resolveSignerForNode).mockResolvedValue({
      kind: "eoa",
      ownerAddress: "0xwalletaddress",
    });
  });

  afterEach(() => {
    mockIsGasSponsorshipEnabled.mockReturnValue(false);
    mockExecuteSponsoredContractTransaction.mockResolvedValue(null);
    mockExecuteContractCall.mockResolvedValue(RECEIPT);
  });

  it("reports the route the adapter broadcast on", async () => {
    mockExecuteContractCall.mockImplementationOnce(
      sendsVia("private-relay", true)
    );

    const result = await writeContractCore(input);

    expect(result).toMatchObject({
      success: true,
      route: "private-relay",
      included: true,
    });
  });

  it("reports included for an on-chain revert", async () => {
    mockExecuteContractCall.mockImplementationOnce(
      sendsVia("public", true, new Error("reverted"))
    );

    const result = await writeContractCore(input);

    expect(result).toMatchObject({
      success: false,
      route: "public",
      included: true,
    });
  });

  it("reports neither field when nothing was sent", async () => {
    mockExecuteContractCall.mockRejectedValueOnce(
      new PreBroadcastNetworkError("ECONNREFUSED", new Error("ECONNREFUSED"))
    );

    const result = await writeContractCore(input);

    // The refused send itself, not an earlier failure.
    expect(result).toMatchObject({ success: false, broadcastAttempted: false });
    expect("route" in result).toBe(false);
    expect("included" in result).toBe(false);
  });

  it("reports the outer transaction's route for a Safe send", async () => {
    vi.mocked(resolveSignerForNode).mockResolvedValue({
      kind: "safe",
      ownerAddress: "0xwalletaddress",
      safeAddress: "0x9999999999999999999999999999999999999999",
      safeWalletId: "safe-1",
    });
    vi.mocked(executeContractCallAsSafe).mockImplementationOnce(
      sendsVia("public", true)
    );

    const result = await writeContractCore(input);

    expect(result).toMatchObject({ route: "public", included: true });
  });

  it("reports sponsored for a gas-sponsored send", async () => {
    mockIsGasSponsorshipEnabled.mockReturnValue(true);
    mockExecuteSponsoredContractTransaction.mockResolvedValue({
      transactionHash: "0xsponsored",
      gasUsed: "21000",
      gasUsedUnits: "21000",
      effectiveGasPrice: "1000000000",
    });

    const result = await writeContractCore(input);

    expect(result).toMatchObject({
      success: true,
      sponsored: true,
      route: "sponsored",
      included: true,
    });
  });

  it("keeps route and included on a softened failure", () => {
    const softened = applyFailOnError(
      {
        success: false,
        error: "reverted",
        route: "public",
        included: true,
      },
      false
    );

    expect(softened).toMatchObject({
      success: true,
      route: "public",
      included: true,
    });
  });
});
