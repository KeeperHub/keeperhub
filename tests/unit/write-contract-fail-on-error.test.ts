import { beforeEach, describe, expect, it, vi } from "vitest";

// Write Contract's failOnError toggle: when off, a failure encountered while
// attempting the on-chain send (signer/RPC/revert) is softened into
// { success: true, error, rejection? } so the workflow continues, mirroring
// HTTP Request's failOnError. Config/validation failures (errorClass
// USER/SYSTEM) always hard-fail regardless, and the error is redacted the
// same way withStepLogging redacts a hard failure.

vi.mock("server-only", () => ({}));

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
  },
  logUserError: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve([]),
        }),
      }),
    }),
  },
}));

vi.mock("@/lib/db/schema", () => ({
  workflowExecutions: { id: "id", userId: "userId", workflowId: "workflowId" },
}));

vi.mock("drizzle-orm", () => ({
  eq: () => ({}),
  and: () => ({}),
  // Column defaults in lib/db/schema-extensions.ts run at import time.
  sql: () => ({}),
}));

vi.mock("@/lib/utils/id", () => ({
  generateId: () => "test-unique-id",
}));

vi.mock("@/lib/utils", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/utils")>("@/lib/utils");
  return {
    ...actual,
    getErrorMessage: (e: unknown) =>
      e instanceof Error ? e.message : String(e),
  };
});

vi.mock("@/lib/rpc/network-utils", () => ({
  getChainIdFromNetwork: vi.fn().mockReturnValue(1),
}));

vi.mock("@/lib/rpc/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/engine")>()),
  rpc: { evm: vi.fn(), solana: vi.fn(), route: vi.fn() },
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
  getAddressUrl: vi.fn(),
  getTxUrl: vi.fn(),
}));

vi.mock("@/lib/abi/struct-args", () => ({
  reshapeArgsForAbi: vi.fn().mockImplementation((args: unknown[]) => args),
  coerceArgsForAbi: vi.fn().mockImplementation((args: unknown[]) => args),
}));

vi.mock("@/lib/abi/validate-args", () => ({
  validateArgsForAbi: vi.fn().mockReturnValue({ ok: true }),
}));

vi.mock("@/lib/abi/utils", () => ({
  findAbiFunction: vi.fn().mockReturnValue({
    name: "work",
    stateMutability: "nonpayable",
  }),
}));

vi.mock("@/lib/abi/function-key", () => ({
  getAbiFunctionKey: vi.fn().mockReturnValue("work"),
}));

vi.mock("@/lib/web3/chain-adapter", () => ({
  getChainAdapter: vi.fn().mockReturnValue({
    executeContractCall: vi.fn(),
    getTransactionUrl: vi.fn(),
  }),
}));

vi.mock("@/lib/web3/decode-revert-error", () => ({
  formatContractError: vi
    .fn()
    .mockReturnValue("Contract call failed: Error(Splitter/kicked-too-soon)"),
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
  initializeWalletSigner: vi.fn(),
}));

vi.mock("@/lib/safe/signer-resolver", () => ({
  SIGNER_MODE: { EOA: "eoa", SAFE: "safe", SAFE_ROLE: "safe-role" },
  resolveSignerMode: vi.fn(),
  resolveSignerForNode: vi.fn().mockResolvedValue({
    kind: "eoa",
    ownerAddress: "0xwalletaddress",
  }),
}));

vi.mock("@/lib/safe/execute-as-safe", () => ({
  executeContractCallAsSafe: vi.fn(),
  executeContractCallAsRole: vi.fn(),
}));

vi.mock("@/lib/web3/trace-executed-call", () => ({
  traceExecutedCall: vi.fn(),
}));

vi.mock("@/lib/web3/sponsored-transaction-manager", () => ({
  executeSponsoredContractTransaction: vi.fn(),
}));

vi.mock("@/lib/web3/sponsored-send-error", () => ({
  resolveSponsoredSendError: vi.fn(),
}));

vi.mock("@/lib/web3/sponsorship-feature-flag", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/web3/sponsorship-feature-flag")
  >()),
  isGasSponsorshipEnabled: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/web3/transaction-manager", () => ({
  withNonceSession: vi.fn(),
}));

import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
// Import SUT after all mocks
import {
  applyFailOnError,
  type WriteContractResult,
} from "@/plugins/web3/steps/write-contract-core";

describe("applyFailOnError", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passes through a genuine success unchanged", () => {
    const success: WriteContractResult = {
      success: true,
      transactionHash: "0xhash",
      transactionLink: "https://etherscan.io/tx/0xhash",
      gasUsed: "1000",
      gasUsedUnits: "21000",
      effectiveGasPrice: "1000000000",
    };

    expect(applyFailOnError(success, undefined)).toEqual(success);
    expect(applyFailOnError(success, false)).toEqual(success);
  });

  it("hard-fails an execution error by default (failOnError unset)", () => {
    const failure: WriteContractResult = {
      success: false,
      error: "Contract call failed: Error(Splitter/kicked-too-soon)",
    };

    expect(applyFailOnError(failure, undefined)).toEqual(failure);
  });

  it("softens an execution error into success when failOnError is false", () => {
    const failure: WriteContractResult = {
      success: false,
      error: "Contract call failed: Error(Splitter/kicked-too-soon)",
    };

    expect(applyFailOnError(failure, false)).toEqual({
      success: true,
      error: "Contract call failed: Error(Splitter/kicked-too-soon)",
      rejection: undefined,
    });
  });

  it("redacts provider URLs out of the softened error before returning", () => {
    const failure: WriteContractResult = {
      success: false,
      error:
        'Contract call failed: could not coalesce error (info={ "requestUrl": "https://lb.drpc.live/ethereum/FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAAAAAAAAAAAAAA" }, code=UNKNOWN_ERROR)',
    };

    const result = applyFailOnError(failure, false);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.error).not.toContain("lb.drpc.live");
      expect(result.error).not.toContain("FAKE_TEST_KEY_DO_NOT_USE");
      expect(result.error).toContain("[REDACTED-URL]");
      expect(result.error).toContain("could not coalesce error");
    }
  });

  it("softens the string 'false' the same as boolean false", () => {
    const failure: WriteContractResult = {
      success: false,
      error: "RPC timeout",
    };

    const result = applyFailOnError(failure, "false");
    expect(result.success).toBe(true);
  });

  it("preserves rejection classification on a softened result", () => {
    const failure: WriteContractResult = {
      success: false,
      error: "Contract call failed: Error(Splitter/kicked-too-soon)",
      rejection: { kind: "custom-error", name: "KickedTooSoon" } as never,
    };

    const result = applyFailOnError(failure, false);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.rejection).toEqual({
        kind: "custom-error",
        name: "KickedTooSoon",
      });
    }
  });

  it("never forwards a reverted transaction's hash into a softened result", () => {
    const failure: WriteContractResult = {
      success: false,
      error: "Transaction reverted: Guard/not-allowed (tx 0xabc)",
      transactionHash: "0xabc",
      chainId: 1,
      sponsored: true,
    };

    const result = applyFailOnError(failure, false);
    expect(result.success).toBe(true);
    if (result.success) {
      // KEEP-1084 put transactionHash/chainId/sponsored on the failure
      // variant so the direct-execution finalizer can persist a receipt for
      // a genuine, non-softened failure. Carrying them into a softened
      // success would feed a known-reverted hash into the KEEP-966
      // reconciliation gate, which expects every success-side
      // transactionHash to verify as a successful receipt.
      expect(result.transactionHash).toBeUndefined();
      expect(result.chainId).toBeUndefined();
      expect(result.sponsored).toBeUndefined();
    }
  });

  it("never softens a USER-classified validation error, even when failOnError is false", () => {
    const failure: WriteContractResult = {
      success: false,
      error: "Function 'work' not found in ABI",
      errorClass: ExecutionErrorType.USER,
    };

    expect(applyFailOnError(failure, false)).toEqual(failure);
  });

  it("never softens a SYSTEM-classified error, even when failOnError is false", () => {
    const failure: WriteContractResult = {
      success: false,
      error: "Failed to get wallet address",
      errorClass: ExecutionErrorType.SYSTEM,
    };

    expect(applyFailOnError(failure, false)).toEqual(failure);
  });

  /**
   * KEEP-1281: the shape the core actually returns for an OnChainPendingError
   * -- a broadcast hash plus the SYSTEM class the catch block stamps on a
   * pending send. Softening this to success would tell the workflow to carry
   * on past a transfer that may still be landing, and would feed a hash the
   * chain has not confirmed into the KEEP-966 success gate.
   */
  it("never softens a broadcast whose receipt could not be read", () => {
    const pending: WriteContractResult = {
      success: false,
      error: "Transaction sent but receipt could not be read (timeout)",
      errorClass: ExecutionErrorType.SYSTEM,
      transactionHash: "0xinflight",
      chainId: 1,
    };

    const softened = applyFailOnError(pending, false);

    expect(softened).toEqual(pending);
    expect(softened.success).toBe(false);
  });

  it("softens an EXTERNAL-classified relay outage when failOnError is false", () => {
    const failure: WriteContractResult = {
      success: false,
      error: "RPC failed on primary endpoint: timeout",
      errorClass: ExecutionErrorType.EXTERNAL,
    };

    // A third-party endpoint being down is transient, unlike the config faults
    // above, so it is exactly what the toggle exists to continue past.
    expect(applyFailOnError(failure, false)).toEqual({
      success: true,
      error: "RPC failed on primary endpoint: timeout",
      rejection: undefined,
    });
    expect(applyFailOnError(failure, undefined)).toEqual(failure);
  });
});
