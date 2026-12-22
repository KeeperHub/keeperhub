/**
 * Unit tests for lib/execute/simulate.ts.
 *
 * The simulate helpers route every chain call through
 * rpcManager.executeWithFailover (so a primary-RPC blip falls over to
 * the chain's fallback). These tests mock that boundary and assert:
 *
 *   - happy path: gas + decoded return value come back serialised
 *   - revert path: provider throws -> decoded reason in revertReason
 *   - empty-wallet path: a revert-data-less estimateGas failure is
 *     attributed to the funding address with code "insufficient_balance",
 *     and is NOT claimed when the balance covers the value or cannot be read
 *   - input-validation paths short-circuit before any RPC call
 *   - simulateTokenTransfer resolves the token address via
 *     parseTokenAddress (same helper the broadcast path uses) and
 *     fetches on-chain decimals when not provided
 *
 * Run with: pnpm vitest tests/unit/execute-simulate.test.ts
 */

import { ethers } from "ethers";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const FROM_ADDRESS = "0xaa0000000000000000000000000000000000aa00";
const CONTRACT_ADDRESS = "0xbb0000000000000000000000000000000000bb00";
const RECIPIENT_ADDRESS = "0xcc0000000000000000000000000000000000cc00";

// Hoisted spies so the vi.mock factories below can reference them.
const rpcSpies = vi.hoisted(() => ({
  executeWithFailover: vi.fn(),
  getChainIdFromNetwork: vi.fn(),
  getOrganizationWalletAddress: vi.fn(),
  rpcManager: vi.fn(),
  isSolanaChain: vi.fn(),
  parseTokenAddress: vi.fn(),
  chainsLookup: vi.fn(() => Promise.resolve([{ symbol: "ETH" }])),
  // Empty by default: no row means the token is not a recognised stablecoin,
  // so the ceiling is not engaged and the existing cases are unaffected.
  supportedTokensLookup: vi.fn(() => Promise.resolve([] as unknown[])),
}));

vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: rpcSpies.getOrganizationWalletAddress,
}));

vi.mock("@/lib/rpc/network-utils", () => ({
  getChainIdFromNetwork: rpcSpies.getChainIdFromNetwork,
}));

vi.mock("@/lib/rpc/engine", async () => ({
  ...(await vi.importActual("@/lib/rpc/engine/types")),
  ...(await vi.importActual("@/lib/rpc/engine/scope")),
  ...(await vi.importActual("@/lib/rpc/engine/route-error")),
  rpc: {
    evm: async (...args: unknown[]) => ({
      manager: await rpcSpies.rpcManager(...args),
    }),
  },
}));

vi.mock("@/lib/rpc/solana-chains", () => ({
  isSolanaChain: rpcSpies.isSolanaChain,
}));

vi.mock("@/plugins/web3/steps/transfer-token-core", () => ({
  parseTokenAddress: rpcSpies.parseTokenAddress,
}));

vi.mock("@/lib/logging", () => ({
  logSystemError: vi.fn(),
  ErrorCategory: { DATABASE: "database" },
  // Emitted by the stablecoin ceiling when it refuses. Absent from this mock
  // the call throws and the refusal surfaces as an unrelated failure.
  logSecurityEvent: vi.fn(),
}));

// getNativeSymbol reads the chain's symbol from the seeded `chains` table.
// Only the insufficient-balance path touches it, and only for wording.
// Routed through a spy so a test can make the lookup reject and pin the
// documented degradation ("native") instead of a thrown error.
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        // Two call shapes share this stub. The chains lookup ends in .limit();
        // loadStablecoin in stablecoin-cap.ts awaits .where() directly, because
        // it reads the chain's whole token list and matches in JS. Returning a
        // promise that also carries .limit satisfies both without branching on
        // the table.
        where: () => {
          const pending = Promise.resolve(
            rpcSpies.supportedTokensLookup()
          ) as Promise<unknown> & { limit: () => unknown };
          pending.limit = () => rpcSpies.chainsLookup();
          return pending;
        },
      }),
    }),
  },
}));

// Coupling note: this stub exports only `chains`, which is every table the
// module graph under test currently reads (wallet-helpers and
// transfer-token-core are themselves mocked above, so the real schema never
// loads). If native-balance.ts ever reads a second table, Vitest fails this
// file with "No X export is defined on the mock" — add the table here.
vi.mock("@/lib/db/schema", () => ({
  chains: { chainId: "chain_id", symbol: "symbol" },
  // Read by loadStablecoin, which the ceiling calls on the simulate path so a
  // dry run reports the same refusal a broadcast would.
  supportedTokens: {
    chainId: "chain_id",
    tokenAddress: "token_address",
    decimals: "decimals",
    symbol: "symbol",
    isStablecoin: "is_stablecoin",
  },
}));

// Import after mocks so the simulate module binds to the stubbed deps.
import {
  prepareSimulationCall,
  simulateContractCall,
  simulateNativeTransfer,
  simulateTokenTransfer,
} from "@/lib/execute/simulate";
import { RpcRouteError, RpcRouteErrorCode } from "@/lib/rpc/engine/route-error";
import { orgScope } from "@/lib/rpc/engine/scope";

const {
  executeWithFailover,
  getChainIdFromNetwork,
  getOrganizationWalletAddress,
  rpcManager,
  isSolanaChain,
  parseTokenAddress,
} = rpcSpies;

// Minimal ABI for a read with one address arg returning uint256.
const READ_ABI = JSON.stringify([
  {
    type: "function",
    name: "balanceOf",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
  },
]);

// Minimal ABI for a write with no return value (e.g. setValue(uint256)).
const WRITE_ABI = JSON.stringify([
  {
    type: "function",
    name: "setValue",
    inputs: [{ name: "value", type: "uint256" }],
    outputs: [],
    stateMutability: "nonpayable",
  },
]);

function resetSpies(): void {
  vi.clearAllMocks();
  getChainIdFromNetwork.mockReturnValue(1);
  getOrganizationWalletAddress.mockResolvedValue(FROM_ADDRESS);
  rpcManager.mockResolvedValue({ executeWithFailover });
  isSolanaChain.mockReturnValue(false);
}

describe("simulateContractCall", () => {
  it("B2 refuses a bare overloaded name before RPC", async () => {
    resetSpies();
    executeWithFailover.mockResolvedValue([BigInt(45_000), "0x"]);
    const abi = [
      {
        type: "function",
        name: "swap",
        inputs: [{ name: "amount", type: "uint256" }],
        outputs: [],
      },
      {
        type: "function",
        name: "swap",
        inputs: [
          {
            name: "params",
            type: "tuple",
            components: [
              { name: "token", type: "address" },
              { name: "amount", type: "uint256" },
            ],
          },
        ],
        outputs: [],
      },
    ];
    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: JSON.stringify(abi),
      functionName: "swap",
      functionArgs: "[1]",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("matches 2 overloads");
    }
    expect(rpcManager).not.toHaveBeenCalled();
    expect(executeWithFailover).not.toHaveBeenCalled();
  });

  it("B2 accepts duplicate entries of the same canonical signature", async () => {
    resetSpies();
    executeWithFailover.mockResolvedValueOnce([BigInt(45_000), "0x"]);
    const entry = JSON.parse(WRITE_ABI)[0];
    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: JSON.stringify([
        entry,
        { ...entry, inputs: [{ name: "renamed", type: "uint256" }] },
      ]),
      functionName: "setValue",
      functionArgs: "[1]",
    });
    expect(result.success).toBe(true);
    expect(executeWithFailover).toHaveBeenCalledTimes(1);
  });

  // The contract-call route calls this function directly rather than going
  // through simulateTokenTransfer, so gating only the latter left
  // POST /api/execute/contract-call?simulate=true reporting a clean dry run
  // for a send the broadcast path then refuses.
  it("reports the stablecoin ceiling on a direct contract-call simulation", async () => {
    resetSpies();
    rpcSpies.supportedTokensLookup.mockResolvedValueOnce([
      {
        tokenAddress: CONTRACT_ADDRESS,
        decimals: 6,
        symbol: "USDC",
        isStablecoin: true,
      },
    ]);

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: JSON.stringify([
        {
          name: "transfer",
          type: "function",
          inputs: [
            { name: "to", type: "address" },
            { name: "amount", type: "uint256" },
          ],
          outputs: [{ name: "", type: "bool" }],
        },
      ]),
      functionName: "transfer",
      // 5,000 USDC at 6 decimals, well past the ceiling.
      functionArgs: JSON.stringify([RECIPIENT_ADDRESS, "5000000000"]),
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("per-transaction limit");
    }
    // Refused before any RPC work: the answer is knowable without simulating.
    expect(executeWithFailover).not.toHaveBeenCalled();
  });

  it("returns gas + decoded return value when the call succeeds", async () => {
    resetSpies();
    // ABI-encoded uint256(123)
    const encoded123 =
      "0x000000000000000000000000000000000000000000000000000000000000007b";
    executeWithFailover.mockResolvedValueOnce([BigInt(45_000), encoded123]);

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: READ_ABI,
      functionName: "balanceOf",
      functionArgs: JSON.stringify([FROM_ADDRESS]),
    });

    expect(result.success).toBe(true);
    expect(result.status).toBe("simulated");
    expect(result.from).toBe(FROM_ADDRESS);
    expect(result.to).toBe(CONTRACT_ADDRESS);
    expect(result.wouldRevert).toBe(false);
    if (result.success) {
      expect(result.gasEstimate).toBe("45000");
      expect(result.simulatedReturnValue).toBe("123");
    }
    // Failover wrapper is used, not provider.call directly.
    expect(executeWithFailover).toHaveBeenCalledTimes(1);
    expect(executeWithFailover).toHaveBeenCalledWith(
      expect.any(Function),
      "preflight"
    );
  });

  it("decodes the return value when the key is a legacy tuple spelling", async () => {
    // API callers still send keys stored before tuples were expanded, such as
    // `f(tuple)`. Resolving that key is only half the job: the call data and
    // the returned bytes both have to go through a signature ethers accepts,
    // or the decode fails silently and the caller gets raw hex back.
    resetSpies();
    const encoded42 =
      "0x000000000000000000000000000000000000000000000000000000000000002a";
    executeWithFailover.mockResolvedValueOnce([BigInt(30_000), encoded42]);

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: JSON.stringify([
        {
          type: "function",
          name: "f",
          inputs: [{ name: "x", type: "uint256" }],
          outputs: [{ name: "", type: "uint256" }],
          stateMutability: "view",
        },
        {
          type: "function",
          name: "f",
          inputs: [
            {
              name: "p",
              type: "tuple",
              components: [{ name: "a", type: "uint256" }],
            },
          ],
          outputs: [{ name: "", type: "uint256" }],
          stateMutability: "view",
        },
      ]),
      functionName: "f(tuple)",
      functionArgs: JSON.stringify([{ a: "7" }]),
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.simulatedReturnValue).toBe("42");
    }
  });

  it("returns wouldRevert with a decoded reason when failover rejects", async () => {
    resetSpies();
    // Build a CALL_EXCEPTION-shaped error carrying a standard
    // Error(string) revert. Selector + ABI-encoded reason.
    const errorSelector = "0x08c379a0";
    const encodedReason = ethers.AbiCoder.defaultAbiCoder().encode(
      ["string"],
      ["Insufficient balance"]
    );
    const revertError = { data: errorSelector + encodedReason.slice(2) };
    executeWithFailover.mockRejectedValueOnce(revertError);

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: JSON.stringify(["999"]),
    });

    expect(result.success).toBe(false);
    expect(result.wouldRevert).toBe(true);
    if (!result.success && result.failureKind !== "unavailable") {
      expect(result.failureKind).toBe("revert");
      expect(result.revertReason).toContain("Insufficient balance");
      expect(result.error).toBe(result.revertReason);
    }
  });

  it("returns the closed panic code with the exact panicCode hex", async () => {
    resetSpies();
    const encodedCode = ethers.AbiCoder.defaultAbiCoder().encode(
      ["uint256"],
      [17]
    );
    executeWithFailover.mockRejectedValueOnce({
      data: `0x4e487b71${encodedCode.slice(2)}`,
    });

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: JSON.stringify(["999"]),
    });

    expect(result.success).toBe(false);
    if (!result.success && result.failureKind !== "unavailable") {
      expect(result.failureKind).toBe("revert");
      expect(result.code).toBe("panic");
      expect(result.panicCode).toBe("0x11");
      expect(result.revertReason).toBe("Panic(ArithmeticOverflowUnderflow)");
    }
  });

  // #2430: a revert raised in a callee, not in the contract being called. The
  // ABI that encodes `setValue` cannot name it, so it arrives as hex and the
  // caller learns nothing from a field that is supposed to carry the reason.
  const CALLEE_ERROR = "error ReleaseBlocked(uint256 jobId, bytes32 reason)";
  const CALLEE_ERROR_DATA = new ethers.Interface([
    CALLEE_ERROR,
  ]).encodeErrorResult("ReleaseBlocked", [
    BigInt(8),
    "0x455f5354414c4500000000000000000000000000000000000000000000000000",
  ]);
  const CALLEE_ERROR_ABI = JSON.stringify([
    {
      type: "error",
      name: "ReleaseBlocked",
      inputs: [
        { name: "jobId", type: "uint256" },
        { name: "reason", type: "bytes32" },
      ],
    },
  ]);

  it("decodes a callee's custom error when its ABI travels in errorAbis", async () => {
    resetSpies();
    executeWithFailover.mockRejectedValueOnce({
      data: CALLEE_ERROR_DATA,
      message: "execution reverted (unknown custom error)",
    });

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: JSON.stringify(["1"]),
      errorAbis: [CALLEE_ERROR_ABI],
    });

    expect(result.success).toBe(false);
    expect(result.wouldRevert).toBe(true);
    if (!result.success && result.failureKind !== "unavailable") {
      expect(result.failureKind).toBe("revert");
      expect(result.revertReason).toContain("ReleaseBlocked(8");
      expect(result.revertReason).toContain("0x455f5354414c45");
    }
  });

  it("leaves that error undecoded when errorAbis is absent", async () => {
    // The same request without the extra ABI, so the case above is evidence
    // about the field rather than about the fixture.
    resetSpies();
    executeWithFailover.mockRejectedValueOnce({
      data: CALLEE_ERROR_DATA,
      message: "execution reverted (unknown custom error)",
    });

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: JSON.stringify(["1"]),
    });

    expect(result.success).toBe(false);
    if (!result.success && result.failureKind !== "unavailable") {
      expect(result.revertReason).not.toContain("ReleaseBlocked");
      expect(result.revertReason).toContain("unknown custom error");
      // The bytes are kept, which is how a caller knows more ABI would help.
      expect(result.undecodedRevertData).toBe(CALLEE_ERROR_DATA);
    }
  });

  it("returns unavailable instead of claiming an RPC outage would revert", async () => {
    resetSpies();
    executeWithFailover.mockRejectedValueOnce(
      new Error(
        "RPC failed on both endpoints. Primary: timeout. Fallback: timeout"
      )
    );

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: JSON.stringify(["1"]),
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("unavailable");
      expect(result.wouldRevert).toBe(false);
      expect(result.error).toContain("Simulation unavailable");
      expect("revertReason" in result).toBe(false);
    }
  });

  it("attributes an undecodable failure on a value-bearing call to an empty wallet", async () => {
    resetSpies();
    // No revert data to decode, and the wallet cannot cover the 1 ETH value.
    executeWithFailover.mockRejectedValueOnce(
      new Error('missing revert data (action="estimateGas")')
    );
    executeWithFailover.mockResolvedValueOnce(ethers.parseEther("0.25"));

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: JSON.stringify(["1"]),
      value: "1.0",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("insufficient_balance");
      expect(result.shortfallWei).toBe(ethers.parseEther("0.75").toString());
      expect(result.revertReason).toContain("Have: 0.25, Need: 1.0");
      // Attribution adds, it does not replace: the node's own message
      // survives even when the shortfall claim takes over revertReason.
      expect(result.originalError).toContain("missing revert data");
      // The node returned no revert data here, so there is none to keep.
      expect(result.undecodedRevertData).toBeUndefined();
    }
  });

  it("keeps undecodable revert data alongside the shortfall claim", async () => {
    resetSpies();
    // Revert data the decode path cannot touch: the selector is not in the
    // supplied ABI, not in the common-errors list, and not Error(string).
    // The wallet is short too, so both facts are true at once.
    const undecodable = `0x1234abcd${"00".repeat(32)}`;
    executeWithFailover.mockRejectedValueOnce({
      data: undecodable,
      message: "execution reverted (unknown custom error)",
    });
    executeWithFailover.mockResolvedValueOnce(ethers.parseEther("0.25"));

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: JSON.stringify(["1"]),
      value: "1.0",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      // The shortfall is real, so it is still reported...
      expect(result.code).toBe("insufficient_balance");
      expect(result.shortfallWei).toBe(ethers.parseEther("0.75").toString());
      // ...but the harder half to rediscover is kept: raw data for a
      // selector lookup, the selector named in the message, the node's
      // wording verbatim, and a warning that funding may not be the fix.
      expect(result.undecodedRevertData).toBe(undecodable);
      expect(result.revertReason).toContain("0x1234abcd");
      expect(result.revertReason).toContain("funding alone may not");
      expect(result.originalError).toBe(
        "execution reverted (unknown custom error)"
      );
    }
  });

  it("reports a chain-agnostic symbol when the chains lookup fails", async () => {
    resetSpies();
    rpcSpies.chainsLookup.mockRejectedValueOnce(new Error("db unavailable"));
    executeWithFailover.mockRejectedValueOnce(
      new Error('missing revert data (action="estimateGas")')
    );
    executeWithFailover.mockResolvedValueOnce(BigInt(0));

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: JSON.stringify(["1"]),
      value: "1.0",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      // A DB blip degrades the wording; it must not replace the real
      // failure with a database error of its own.
      expect(result.code).toBe("insufficient_balance");
      expect(result.nativeSymbol).toBe("native");
      expect(result.revertReason).toContain("Insufficient native balance");
    }
  });

  it("returns wouldRevert when the ABI is not valid JSON", async () => {
    resetSpies();
    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: "not json",
      functionName: "setValue",
    });
    expect(result.success).toBe(false);
    expect(result.wouldRevert).toBe(true);
    if (!result.success) {
      expect(result.revertReason).toContain("ABI is not valid JSON");
    }
    expect(executeWithFailover).not.toHaveBeenCalled();
  });

  it("returns wouldRevert when functionName is not in the ABI", async () => {
    resetSpies();
    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "nope",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.revertReason).toContain("Function nope not found in ABI");
    }
    expect(executeWithFailover).not.toHaveBeenCalled();
  });

  it("returns wouldRevert when functionArgs is not valid JSON", async () => {
    resetSpies();
    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: "not json",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.revertReason).toContain("functionArgs is not valid JSON");
    }
    expect(executeWithFailover).not.toHaveBeenCalled();
  });

  it("returns wouldRevert when functionArgs is not a JSON array", async () => {
    resetSpies();
    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: JSON.stringify({ foo: "bar" }),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.revertReason).toContain(
        "functionArgs must be a JSON array"
      );
    }
  });

  it("returns wouldRevert when value is not a valid ether amount", async () => {
    resetSpies();
    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      value: "not-a-number",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.revertReason).toContain("Invalid value");
    }
  });

  it("returns validation when the selected network is invalid", async () => {
    resetSpies();
    getChainIdFromNetwork.mockImplementationOnce(() => {
      throw new Error("Unknown network: invalid-chain");
    });

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "invalid-chain",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: '["1"]',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("validation");
      expect(result.error).toContain("Unknown network");
    }
    expect(rpcManager).not.toHaveBeenCalled();
  });

  it("returns unavailable instead of rejecting when wallet resolution fails", async () => {
    resetSpies();
    getOrganizationWalletAddress.mockRejectedValueOnce(
      new Error("wallet database unavailable")
    );

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: '["1"]',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("unavailable");
      expect(result.wouldRevert).toBe(false);
      expect(result.error).toContain("organization wallet");
    }
    expect(rpcManager).not.toHaveBeenCalled();
  });

  it("returns unavailable instead of rejecting when provider setup fails", async () => {
    resetSpies();
    rpcManager.mockRejectedValueOnce(new Error("provider config missing"));

    const result = await simulateContractCall({
      organizationId: "org_test",
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: '["1"]',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("unavailable");
      expect(result.wouldRevert).toBe(false);
      expect(result.error).toContain("provider initialization");
    }
  });
});

describe("simulateNativeTransfer", () => {
  it("returns gas estimate when the network accepts the transfer", async () => {
    resetSpies();
    // EOA recipient: estimateGas returns 21000, provider.call returns
    // "0x" (no return data), so simulatedReturnValue ends up null.
    executeWithFailover.mockResolvedValueOnce([BigInt(21_000), "0x"]);

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.5",
    });

    expect(result.success).toBe(true);
    expect(result.wouldRevert).toBe(false);
    if (result.success) {
      expect(result.gasEstimate).toBe("21000");
      expect(result.from).toBe(FROM_ADDRESS);
      expect(result.to).toBe(RECIPIENT_ADDRESS);
      expect(result.simulatedReturnValue).toBeNull();
    }
    expect(executeWithFailover).toHaveBeenCalledWith(
      expect.any(Function),
      "preflight"
    );
  });

  it("simulates from the address it is given, without reading the primary", async () => {
    resetSpies();
    executeWithFailover.mockResolvedValueOnce([BigInt(21_000), "0x"]);
    const workflowWallet = "0xcc0000000000000000000000000000000000cc00";

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      fromAddress: workflowWallet,
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.5",
    });

    expect(result.success && result.from).toBe(workflowWallet);
    expect(getOrganizationWalletAddress).not.toHaveBeenCalled();
  });

  it("simulates a contract call and a token transfer from the address it is given", async () => {
    const workflowWallet = "0xcc0000000000000000000000000000000000cc00";
    resetSpies();
    executeWithFailover.mockResolvedValueOnce([BigInt(45_000), "0x"]);
    const call = await simulateContractCall({
      organizationId: "org_test",
      fromAddress: workflowWallet,
      network: "1",
      contractAddress: CONTRACT_ADDRESS,
      abi: WRITE_ABI,
      functionName: "setValue",
      functionArgs: "[1]",
    });
    expect(call.success && call.from).toBe(workflowWallet);

    parseTokenAddress.mockResolvedValueOnce(CONTRACT_ADDRESS);
    executeWithFailover.mockResolvedValueOnce(BigInt(6));
    executeWithFailover.mockResolvedValueOnce([
      BigInt(65_000),
      "0x0000000000000000000000000000000000000000000000000000000000000001",
    ]);
    const token = await simulateTokenTransfer({
      organizationId: "org_test",
      fromAddress: workflowWallet,
      network: "1",
      tokenConfig: JSON.stringify({ supportedTokenId: "usdc-mainnet" }),
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "12.5",
    });
    expect(token.success && token.from).toBe(workflowWallet);
    expect(getOrganizationWalletAddress).not.toHaveBeenCalled();
  });

  it("simulates on the calling organization's RPC route", async () => {
    resetSpies();
    executeWithFailover.mockResolvedValueOnce([BigInt(21_000), "0x"]);

    await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.5",
    });

    expect(rpcManager).toHaveBeenCalledWith(orgScope("org_test"), 1);
  });

  it("reports a route the organization cannot use as a validation failure", async () => {
    resetSpies();
    rpcManager.mockRejectedValueOnce(
      new RpcRouteError(RpcRouteErrorCode.NOT_COVERED, 1)
    );

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.5",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe(
        new RpcRouteError(RpcRouteErrorCode.NOT_COVERED, 1).message
      );
    }
  });

  it("surfaces return data when the recipient is a contract or precompile", async () => {
    resetSpies();
    // 32 bytes of zeros — what a SHA-256 precompile of empty input
    // would return.
    const precompileReturn = `0x${"00".repeat(32)}`;
    executeWithFailover.mockResolvedValueOnce([
      BigInt(24_338),
      precompileReturn,
    ]);

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.000005",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.gasEstimate).toBe("24338");
      expect(result.simulatedReturnValue).toBe(precompileReturn);
    }
  });

  it("returns wouldRevert when estimateGas throws", async () => {
    resetSpies();
    executeWithFailover.mockRejectedValueOnce(
      new Error("insufficient funds for gas * price + value")
    );
    // Balance covers the value, so the node's own message is the truthful
    // answer and must not be replaced by a shortfall claim.
    executeWithFailover.mockResolvedValueOnce(ethers.parseEther("10"));

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.5",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("unavailable");
      expect(result.wouldRevert).toBe(false);
      expect(result.error).toContain("insufficient funds");
      expect(result.code).toBeUndefined();
    }
  });

  it("attributes a revert-data-less estimateGas failure to an empty wallet", async () => {
    resetSpies();
    // What Base (and most nodes) return when `from` cannot cover the value:
    // an error with no revert data, which ethers surfaces as a bare
    // CALL_EXCEPTION naming neither the balance nor the address.
    executeWithFailover.mockRejectedValueOnce(
      new Error(
        'missing revert data (action="estimateGas", data=null, reason=null, code=CALL_EXCEPTION, version=6.16.0)'
      )
    );
    executeWithFailover.mockResolvedValueOnce(BigInt(0));

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.001",
    });

    expect(result.success).toBe(false);
    expect(result.wouldRevert).toBe(true);
    if (!result.success) {
      expect(result.code).toBe("insufficient_balance");
      expect(result.balanceWei).toBe("0");
      expect(result.requiredWei).toBe(ethers.parseEther("0.001").toString());
      expect(result.shortfallWei).toBe(ethers.parseEther("0.001").toString());
      expect(result.nativeSymbol).toBe("ETH");
      // The message has to carry the two facts the caller cannot look up:
      // which address to fund, and by how much.
      expect(result.revertReason).toContain(FROM_ADDRESS);
      expect(result.revertReason).toContain("Have: 0.0, Need: 0.001");
      expect(result.revertReason).toContain("at least 0.001 ETH");
      expect(result.error).toBe(result.revertReason);
      // The node's message is kept even though the shortfall claim is the
      // one surfaced in revertReason.
      expect(result.originalError).toContain("missing revert data");
    }
    // One estimateGas/call round trip, then exactly one balance read.
    expect(executeWithFailover).toHaveBeenCalledTimes(2);
  });

  it("decodes a reverting contract recipient without a supplied ABI", async () => {
    resetSpies();
    // A native send can hit a contract that reverts with Error(string).
    // There is no ABI on this path, but the standard selector still decodes.
    const encodedReason = ethers.AbiCoder.defaultAbiCoder().encode(
      ["string"],
      ["recipient rejects ETH"]
    );
    executeWithFailover.mockRejectedValueOnce({
      data: `0x08c379a0${encodedReason.slice(2)}`,
    });

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.001",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.revertReason).toContain("recipient rejects ETH");
      expect(result.code).toBeUndefined();
      // Decoding wins the revertReason, but the node's message is still kept.
      // Before the shared helper, this path returned the raw message as the
      // whole reason, so discarding it here would lose information.
      expect(result.originalError).toBeDefined();
    }
    // A decoded reason is the specific answer: no balance read is spent.
    expect(executeWithFailover).toHaveBeenCalledTimes(1);
  });

  it("keeps a native send's undecodable revert data when the wallet is short", async () => {
    resetSpies();
    const undecodable = `0x9abcdef0${"11".repeat(32)}`;
    executeWithFailover.mockRejectedValueOnce({
      data: undecodable,
      message: "execution reverted",
    });
    executeWithFailover.mockResolvedValueOnce(BigInt(0));

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.001",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("insufficient_balance");
      expect(result.undecodedRevertData).toBe(undecodable);
      expect(result.revertReason).toContain("0x9abcdef0");
      expect(result.originalError).toBe("execution reverted");
    }
  });

  it("keeps the original error when the balance read itself fails", async () => {
    resetSpies();
    executeWithFailover.mockRejectedValueOnce(new Error("node exploded"));
    executeWithFailover.mockRejectedValueOnce(new Error("balance read failed"));

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0.001",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("unavailable");
      expect(result.wouldRevert).toBe(false);
      expect(result.error).toContain("node exploded");
      expect(result.code).toBeUndefined();
    }
  });

  it("does not read the balance for a zero-value transfer", async () => {
    resetSpies();
    executeWithFailover.mockRejectedValueOnce(new Error("node exploded"));

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "0",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("unavailable");
      expect(result.wouldRevert).toBe(false);
      expect(result.code).toBeUndefined();
    }
    // A zero-value call cannot be short of funds: no extra round trip.
    expect(executeWithFailover).toHaveBeenCalledTimes(1);
  });

  it("rejects Solana as unsupported instead of attempting an EVM simulation", async () => {
    resetSpies();
    getChainIdFromNetwork.mockReturnValueOnce(101);
    isSolanaChain.mockReturnValueOnce(true);

    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "101",
      recipientAddress: "11111111111111111111111111111111",
      amount: "1",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("validation");
      expect(result.error).toContain("EVM networks only");
    }
    expect(getOrganizationWalletAddress).toHaveBeenCalledTimes(1);
    expect(rpcManager).not.toHaveBeenCalled();
  });

  it("rejects a malformed amount before touching the network", async () => {
    resetSpies();
    const result = await simulateNativeTransfer({
      organizationId: "org_test",
      network: "1",
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "potato",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.from).toBe(FROM_ADDRESS);
    }
    expect(executeWithFailover).not.toHaveBeenCalled();
  });
});

describe("simulateTokenTransfer", () => {
  it("resolves the token via parseTokenAddress, fetches decimals on-chain, then simulates", async () => {
    resetSpies();
    parseTokenAddress.mockResolvedValueOnce(CONTRACT_ADDRESS);
    // First failover call: decimals() returns uint8(6) (USDC).
    executeWithFailover.mockResolvedValueOnce(BigInt(6));
    // Second failover call: [estimateGas, returnData] for transfer.
    executeWithFailover.mockResolvedValueOnce([
      BigInt(65_000),
      // ABI-encoded bool(true)
      "0x0000000000000000000000000000000000000000000000000000000000000001",
    ]);

    const result = await simulateTokenTransfer({
      organizationId: "org_test",
      network: "1",
      // No tokenAddress; resolves via tokenConfig.
      tokenConfig: JSON.stringify({ supportedTokenId: "usdc-mainnet" }),
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "12.5",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.to).toBe(CONTRACT_ADDRESS);
      expect(result.gasEstimate).toBe("65000");
      expect(result.simulatedReturnValue).toBe(true);
    }
    expect(parseTokenAddress).toHaveBeenCalledTimes(1);
    // decimals fetch + actual simulate = 2 failover invocations.
    expect(executeWithFailover).toHaveBeenCalledTimes(2);
    expect(executeWithFailover.mock.calls[0]?.[1]).toBe("preflight");
    expect(executeWithFailover.mock.calls[1]?.[1]).toBe("preflight");
  });

  // A dry run that ignored the ceiling reported a clean simulation for a
  // transfer that then failed at broadcast. Agents call simulate to decide
  // whether to send, so the limit has to be discoverable here.
  it("reports the stablecoin ceiling instead of simulating a doomed transfer", async () => {
    resetSpies();
    parseTokenAddress.mockResolvedValueOnce(CONTRACT_ADDRESS);
    rpcSpies.supportedTokensLookup.mockResolvedValueOnce([
      {
        tokenAddress: CONTRACT_ADDRESS,
        decimals: 6,
        symbol: "USDC",
        isStablecoin: true,
      },
    ]);

    const result = await simulateTokenTransfer({
      organizationId: "org_test",
      network: "1",
      tokenAddress: CONTRACT_ADDRESS,
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "5000",
      decimals: 6,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("per-transaction limit");
    }
    // Refused before any RPC work: the ceiling is known without simulating.
    expect(executeWithFailover).not.toHaveBeenCalled();
  });

  it("skips the on-chain decimals lookup when decimals is provided", async () => {
    resetSpies();
    parseTokenAddress.mockResolvedValueOnce(CONTRACT_ADDRESS);
    executeWithFailover.mockResolvedValueOnce([
      BigInt(65_000),
      "0x0000000000000000000000000000000000000000000000000000000000000001",
    ]);

    const result = await simulateTokenTransfer({
      organizationId: "org_test",
      network: "1",
      tokenAddress: CONTRACT_ADDRESS,
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "12.5",
      decimals: 6,
    });

    expect(result.success).toBe(true);
    // Only the simulate call, no decimals preflight.
    expect(executeWithFailover).toHaveBeenCalledTimes(1);
    expect(executeWithFailover.mock.calls[0]?.[1]).toBe("preflight");
  });

  it("rejects when parseTokenAddress cannot resolve a token", async () => {
    resetSpies();
    parseTokenAddress.mockResolvedValueOnce(null);

    const result = await simulateTokenTransfer({
      organizationId: "org_test",
      network: "1",
      tokenConfig: JSON.stringify({ mode: "popular" }),
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "100",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.revertReason).toContain("resolvable");
    }
    // No RPC calls fire on a token-resolve failure.
    expect(executeWithFailover).not.toHaveBeenCalled();
  });

  it("returns unavailable instead of rejecting when token resolution fails", async () => {
    resetSpies();
    parseTokenAddress.mockRejectedValueOnce(
      new Error("token database unavailable")
    );

    const result = await simulateTokenTransfer({
      organizationId: "org_test",
      network: "1",
      tokenConfig: JSON.stringify({ supportedTokenId: "usdc-mainnet" }),
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "100",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("unavailable");
      expect(result.wouldRevert).toBe(false);
      expect(result.error).toContain("token configuration");
    }
    expect(getOrganizationWalletAddress).toHaveBeenCalledTimes(1);
    expect(rpcManager).toHaveBeenCalledTimes(1);
  });

  it("returns unavailable when the decimals RPC is unavailable", async () => {
    resetSpies();
    parseTokenAddress.mockResolvedValueOnce(CONTRACT_ADDRESS);
    executeWithFailover.mockRejectedValueOnce(new Error("RPC timeout"));

    const result = await simulateTokenTransfer({
      organizationId: "org_test",
      network: "1",
      tokenAddress: CONTRACT_ADDRESS,
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "100",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("unavailable");
      expect(result.wouldRevert).toBe(false);
      expect(result.error).toContain("Simulation unavailable");
    }
  });

  it("rejects invalid explicit token decimals before simulating", async () => {
    resetSpies();
    parseTokenAddress.mockResolvedValueOnce(CONTRACT_ADDRESS);

    const result = await simulateTokenTransfer({
      organizationId: "org_test",
      network: "1",
      tokenAddress: CONTRACT_ADDRESS,
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "100",
      decimals: 256,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failureKind).toBe("validation");
      expect(result.error).toContain("Invalid token decimals");
    }
    expect(executeWithFailover).not.toHaveBeenCalled();
  });

  it("rejects an amount that can't be parsed at the resolved decimals", async () => {
    resetSpies();
    parseTokenAddress.mockResolvedValueOnce(CONTRACT_ADDRESS);
    const result = await simulateTokenTransfer({
      organizationId: "org_test",
      network: "1",
      tokenAddress: CONTRACT_ADDRESS,
      recipientAddress: RECIPIENT_ADDRESS,
      amount: "potato",
      decimals: 18,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.revertReason).toContain("Invalid amount for 18 decimals");
    }
    expect(executeWithFailover).not.toHaveBeenCalled();
  });
});

describe("prepareSimulationCall argument order", () => {
  it("reshapes a flat tuple before coercing it, so a bool member reads as given", () => {
    const abi = [
      {
        type: "function",
        name: "setCfg",
        stateMutability: "nonpayable",
        inputs: [
          {
            name: "cfg",
            type: "tuple",
            components: [
              { name: "a", type: "uint256" },
              { name: "b", type: "bool" },
            ],
          },
        ],
        outputs: [],
      },
    ];
    const prepared = prepareSimulationCall({
      contractAddress: "0x00000000000000000000000000000000000000aB",
      abi: JSON.stringify(abi),
      functionName: "setCfg",
      functionArgs: JSON.stringify(["1", "false"]),
    });
    if (!("data" in prepared)) {
      throw new Error(prepared.error);
    }
    const decoded = new ethers.Interface(abi).decodeFunctionData(
      "setCfg",
      prepared.data
    );
    expect(decoded[0].b).toBe(false);
    expect(decoded[0].a).toBe(BigInt(1));
  });
});
