import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mockOwnSafe = vi.hoisted(() => vi.fn());
vi.mock("@/lib/safe/own-safe-target", () => ({
  ownSafeTargetRefusal: (...args: unknown[]) =>
    Promise.resolve(mockOwnSafe(...args)),
}));

const FROM = "0xaa0000000000000000000000000000000000aa00";
const TOKEN = "0xbb0000000000000000000000000000000000bb00";
const VAULT = "0xcc0000000000000000000000000000000000cc00";

const spies = vi.hoisted(() => ({
  send: vi.fn(),
  getChainIdFromNetwork: vi.fn(),
  getOrganizationWalletAddress: vi.fn(),
  rpcManager: vi.fn(),
  isSolanaChain: vi.fn(),
  chainsLookup: vi.fn(() => Promise.resolve([{ symbol: "ETH" }])),
  supportedTokensLookup: vi.fn(() => Promise.resolve([] as unknown[])),
}));

vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: spies.getOrganizationWalletAddress,
}));

vi.mock("@/lib/rpc/network-utils", () => ({
  getChainIdFromNetwork: spies.getChainIdFromNetwork,
}));

vi.mock("@/lib/rpc/engine", async () => ({
  ...(await vi.importActual("@/lib/rpc/engine/types")),
  ...(await vi.importActual("@/lib/rpc/engine/scope")),
  ...(await vi.importActual("@/lib/rpc/engine/route-error")),
  rpc: {
    evm: async (...args: unknown[]) => ({
      manager: await spies.rpcManager(...args),
    }),
  },
}));

vi.mock("@/lib/rpc/solana-chains", () => ({
  isSolanaChain: spies.isSolanaChain,
}));

vi.mock("@/plugins/web3/steps/transfer-token-core", () => ({
  parseTokenAddress: vi.fn(),
}));

vi.mock("@/lib/logging", () => ({
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
  ErrorCategory: { DATABASE: "database", NETWORK_RPC: "network_rpc" },
  logSecurityEvent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => {
          const pending = Promise.resolve(
            spies.supportedTokensLookup()
          ) as Promise<unknown> & { limit: () => unknown };
          pending.limit = () => spies.chainsLookup();
          return pending;
        },
      }),
    }),
  },
}));

vi.mock("@/lib/db/schema", () => ({
  chains: { chainId: "chain_id", symbol: "symbol" },
  supportedTokens: {
    chainId: "chain_id",
    tokenAddress: "token_address",
    decimals: "decimals",
    symbol: "symbol",
    isStablecoin: "is_stablecoin",
  },
}));

import {
  resetSequenceMechanismCache,
  simulateCallSequence,
} from "@/lib/execute/simulate-sequence";
import { logSystemWarn } from "@/lib/logging";

const ERC20_ABI = JSON.stringify([
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
]);

const VAULT_ABI = JSON.stringify([
  {
    type: "function",
    name: "deposit",
    stateMutability: "nonpayable",
    inputs: [
      { name: "assets", type: "uint256" },
      { name: "receiver", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
]);

const APPROVE_THEN_DEPOSIT = [
  {
    contractAddress: TOKEN,
    abi: ERC20_ABI,
    functionName: "approve",
    functionArgs: JSON.stringify([VAULT, "1000"]),
  },
  {
    contractAddress: VAULT,
    abi: VAULT_ABI,
    functionName: "deposit",
    functionArgs: JSON.stringify(["1000", FROM]),
  },
];

const uint256 = (n: bigint) =>
  ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [n]);
const TRUE = ethers.AbiCoder.defaultAbiCoder().encode(["bool"], [true]);

/** ERC20: transfer amount exceeds allowance, as a node returns it. */
const ALLOWANCE_REVERT = ethers.AbiCoder.defaultAbiCoder()
  .encode(["string"], ["ERC20: transfer amount exceeds allowance"])
  .replace("0x", "0x08c379a0");

function run(calls = APPROVE_THEN_DEPOSIT) {
  return simulateCallSequence({
    organizationId: "org_test",
    network: "84532",
    calls,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetSequenceMechanismCache();
  spies.getOrganizationWalletAddress.mockResolvedValue(FROM);
  spies.getChainIdFromNetwork.mockReturnValue(84_532);
  spies.isSolanaChain.mockReturnValue(false);
  spies.supportedTokensLookup.mockResolvedValue([]);
  spies.rpcManager.mockResolvedValue({
    executeWithFailover: (operation: (p: unknown) => unknown) =>
      operation({ send: spies.send }),
  });
});

describe("simulateCallSequence over eth_simulateV1", () => {
  it("sends every call in one request and reports one result each", async () => {
    spies.send.mockResolvedValueOnce([
      {
        calls: [
          { status: "0x1", gasUsed: "0xd881", returnData: TRUE },
          { status: "0x1", gasUsed: "0x7aeb", returnData: uint256(BigInt(7)) },
        ],
      },
    ]);

    const result = await run();

    expect(spies.send).toHaveBeenCalledTimes(1);
    const [method, params] = spies.send.mock.calls[0];
    expect(method).toBe("eth_simulateV1");
    expect(params[0].blockStateCalls[0].calls).toHaveLength(2);
    expect(params[0].blockStateCalls[0].calls[0]).toMatchObject({
      from: FROM,
      to: TOKEN,
    });
    expect(params[0].validation).toBe(false);

    expect(result.mechanism).toBe("eth_simulateV1");
    expect(result.success).toBe(true);
    expect(result.wouldRevert).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.results[0]).toMatchObject({
      success: true,
      gasEstimate: "55425",
    });
    expect(result.results[1]).toMatchObject({
      success: true,
      simulatedReturnValue: "7",
    });
  });

  it("refuses the sequence when one call targets the organization's own Safe", async () => {
    mockOwnSafe.mockReturnValueOnce({
      error: "own safe",
      errorClass: "user",
      index: 1,
    });
    const result = await run();
    expect(result.success).toBe(false);
    expect(mockOwnSafe).toHaveBeenLastCalledWith({
      organizationId: "org_test",
      chainId: 84_532,
      targets: [TOKEN, VAULT],
    });
    expect(JSON.stringify(result.results[1])).toContain("own safe");
    expect(spies.send).not.toHaveBeenCalled();
  });

  it("says the sequence is not atomic", async () => {
    spies.send.mockResolvedValueOnce([
      { calls: [{ status: "0x1", gasUsed: "0x1", returnData: "0x" }] },
    ]);

    const result = await run([APPROVE_THEN_DEPOSIT[0]]);

    expect(result.atomic).toBe(false);
  });

  it("decodes a revert and still reports the calls around it", async () => {
    spies.send.mockResolvedValueOnce([
      {
        calls: [
          {
            status: "0x0",
            gasUsed: "0x8e03",
            returnData: "0x",
            error: {
              code: 3,
              data: ALLOWANCE_REVERT,
              message:
                "execution reverted: ERC20: transfer amount exceeds allowance",
            },
          },
          { status: "0x1", gasUsed: "0x7aeb", returnData: uint256(BigInt(0)) },
        ],
      },
    ]);

    const result = await run();

    expect(result.success).toBe(false);
    expect(result.wouldRevert).toBe(true);
    expect(result.results[0]).toMatchObject({
      success: false,
      wouldRevert: true,
      failureKind: "revert",
    });
    // Formatted by decodeRevertReason, the same helper and wording the
    // single-call path produces for the same revert.
    expect(
      (result.results[0] as { revertReason: string }).revertReason
    ).toContain("ERC20: transfer amount exceeds allowance");
    expect(result.results[1]).toMatchObject({ success: true });
  });

  it("marks calls the node answered nothing for rather than inventing a result", async () => {
    spies.send.mockResolvedValueOnce([
      { calls: [{ status: "0x1", gasUsed: "0x1", returnData: TRUE }] },
    ]);

    const result = await run();

    expect(result.results).toHaveLength(2);
    expect(result.results[1]).toMatchObject({
      success: false,
      failureKind: "unavailable",
      wouldRevert: false,
    });
  });
});

describe("simulateCallSequence on a node without eth_simulateV1", () => {
  function fallbackNode() {
    spies.send.mockImplementation((method: string, params: unknown[]) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(
          new Error("the method eth_simulateV1 does not exist")
        );
      }
      if (method === "eth_call") {
        return Promise.resolve(TRUE);
      }
      if (method === "eth_estimateGas") {
        return Promise.resolve("0x5208");
      }
      if (method === "debug_traceCall") {
        return Promise.resolve({
          post: {
            [TOKEN]: { storage: { "0xslot": "0xvalue" }, nonce: 3 },
          },
        });
      }
      return Promise.reject(
        new Error(`unexpected ${method} ${String(params)}`)
      );
    });
  }

  it("replays each call's state diff as an override for the next one", async () => {
    fallbackNode();

    const result = await run();

    expect(result.mechanism).toBe("state-overrides");
    expect(result.success).toBe(true);

    const calls = spies.send.mock.calls.filter(([m]) => m === "eth_call");
    expect(calls).toHaveLength(2);
    // The first call sees latest state; the second sees what the first wrote.
    expect(calls[0][1][2]).toEqual({});
    expect(calls[1][1][2]).toEqual({
      [TOKEN]: { stateDiff: { "0xslot": "0xvalue" }, nonce: "0x3" },
    });
  });

  it("traces each call against the accumulated state, not the raw chain state", async () => {
    fallbackNode();

    // Three calls so the final-call skip does not remove every trace: the
    // second call's diff seeds the third call's eth_call.
    await run([
      ...APPROVE_THEN_DEPOSIT,
      {
        contractAddress: TOKEN,
        abi: ERC20_ABI,
        functionName: "allowance",
        functionArgs: JSON.stringify([FROM, VAULT]),
      },
    ]);

    const traces = spies.send.mock.calls.filter(
      ([m]) => m === "debug_traceCall"
    );
    // The last call's trace would only feed a nonexistent next call, so it
    // is not sent.
    expect(traces).toHaveLength(2);
    // The first call has nothing to carry, so no overrides are sent.
    expect(traces[0][1][2]).toEqual({
      tracer: "prestateTracer",
      tracerConfig: { diffMode: true },
    });
    // The second call must be traced on top of what the first call wrote;
    // without the overrides its diff is computed against the raw latest
    // state and the state it set up never reaches later calls.
    expect(traces[1][1][2]).toEqual({
      tracer: "prestateTracer",
      tracerConfig: { diffMode: true },
      stateOverrides: {
        [TOKEN]: { nonce: "0x3", stateDiff: { "0xslot": "0xvalue" } },
      },
    });
  });

  it("proves state actually flows: the trace post depends on the state passed in", async () => {
    // A node whose prestateTracer output depends on the state it is given:
    // on raw latest state it writes "0xraw"; when the request already
    // carries a TOKEN entry it writes "0xcarried" instead. A stub that
    // ignored stateOverrides would produce a constant post and could not
    // be told apart from a correct one by request-shape assertions alone.
    spies.send.mockImplementation((method: string, params: unknown[]) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(
          new Error("the method eth_simulateV1 does not exist")
        );
      }
      if (method === "eth_call") {
        return Promise.resolve(TRUE);
      }
      if (method === "eth_estimateGas") {
        return Promise.resolve("0x5208");
      }
      if (method === "debug_traceCall") {
        const opts = (params[2] ?? {}) as {
          stateOverrides?: Record<string, unknown>;
        };
        const carried = Object.keys(opts.stateOverrides ?? {}).length > 0;
        const slot = carried ? "0xcarried" : "0xraw";
        return Promise.resolve({
          post: { [TOKEN]: { storage: { [slot]: "0x1" } } },
        });
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    });

    await run([
      ...APPROVE_THEN_DEPOSIT,
      {
        contractAddress: TOKEN,
        abi: ERC20_ABI,
        functionName: "allowance",
        functionArgs: JSON.stringify([FROM, VAULT]),
      },
    ]);

    const calls = spies.send.mock.calls.filter(([m]) => m === "eth_call");
    // Call 1 was traced on raw state, so only its "0xraw" write is carried.
    expect(calls[1][1][2]).toEqual({
      [TOKEN]: { stateDiff: { "0xraw": "0x1" } },
    });
    // Call 2's trace ran ON TOP of call 1's state, so the "0xcarried" diff
    // it produced must reach call 2's eth_call. If the trace were run
    // against raw latest state instead, this would show 0xraw again.
    expect(calls[2][1][2]).toEqual({
      [TOKEN]: { stateDiff: { "0xraw": "0x1", "0xcarried": "0x1" } },
    });
  });

  it("zeroes slots present in pre.storage that geth omits from post.storage when cleared (#2541)", async () => {
    const ALLOWANCE_SLOT =
      "0x0000000000000000000000000000000000000000000000000000000000000009";
    const NONZERO_ALLOWANCE =
      "0x00000000000000000000000000000000000000000000000000000000000f4240";
    let traceIdx = 0;

    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call") {
        return Promise.resolve(TRUE);
      }
      if (method === "eth_estimateGas") {
        return Promise.resolve("0x5208");
      }
      if (method === "debug_traceCall") {
        traceIdx += 1;
        // Call 1 (approve) writes non-zero allowance into ALLOWANCE_SLOT.
        if (traceIdx === 1) {
          return Promise.resolve({
            pre: { [TOKEN]: { storage: { [ALLOWANCE_SLOT]: ethers.ZeroHash } } },
            post: { [TOKEN]: { storage: { [ALLOWANCE_SLOT]: NONZERO_ALLOWANCE } } },
          });
        }
        // Call 2 (deposit/transferFrom) drains ALLOWANCE_SLOT to zero; geth's
        // prestateTracer (diffMode: true) includes the previous value in
        // pre.storage and omits cleared zero slots from post.storage.
        return Promise.resolve({
          pre: { [TOKEN]: { storage: { [ALLOWANCE_SLOT]: NONZERO_ALLOWANCE } } },
          post: { [TOKEN]: {} },
        });
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    });

    await run([
      ...APPROVE_THEN_DEPOSIT,
      {
        contractAddress: TOKEN,
        abi: ERC20_ABI,
        functionName: "allowance",
        functionArgs: JSON.stringify([FROM, VAULT]),
      },
    ]);

    const calls = spies.send.mock.calls.filter(([m]) => m === "eth_call");
    expect(calls[1][1][2]).toEqual({
      [TOKEN]: { stateDiff: { [ALLOWANCE_SLOT]: NONZERO_ALLOWANCE } },
    });
    expect(calls[2][1][2]).toEqual({
      [TOKEN]: { stateDiff: { [ALLOWANCE_SLOT]: ethers.ZeroHash } },
    });
  });

  it("does not retry eth_simulateV1 for that chain again", async () => {
    fallbackNode();

    await run();
    const firstAttempts = spies.send.mock.calls.filter(
      ([m]) => m === "eth_simulateV1"
    ).length;
    await run();
    const totalAttempts = spies.send.mock.calls.filter(
      ([m]) => m === "eth_simulateV1"
    ).length;

    expect(firstAttempts).toBe(1);
    expect(totalAttempts).toBe(1);
  });

  it("logs the one-time degradation warning when the mechanism flips to state-overrides", async () => {
    fallbackNode();

    const first = await run();
    expect(first.mechanism).toBe("state-overrides");
    // The flip is logged exactly once, at the point the fallback is pinned.
    const warn = vi.mocked(logSystemWarn);
    expect(warn).toHaveBeenCalledTimes(1);
    const [category, message, error, labels] = warn.mock.calls[0];
    expect(category).toBe("network_rpc");
    expect(String(message)).toContain("eth_simulateV1");
    expect(error).toBeDefined();
    expect(labels).toEqual({ chain_id: "84532" });

    // The pinned fallback path stays silent: the warning fires only at the flip.
    const second = await run();
    expect(second.mechanism).toBe("state-overrides");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stops rather than answering as if the earlier call never ran", async () => {
    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call") {
        return Promise.resolve(TRUE);
      }
      if (method === "eth_estimateGas") {
        return Promise.resolve("0x5208");
      }
      return Promise.reject(new Error("prestateTracer is not supported"));
    });

    const result = await run();

    expect(result.results[0]).toMatchObject({ success: true });
    expect(result.results[1]).toMatchObject({
      success: false,
      failureKind: "unavailable",
    });
    // The node's own refusal is carried into the message (previously dropped
    // by the bare catch), so an operator can tell a capability problem from
    // a transport failure.
    expect(String((result.results[1] as { error?: string }).error)).toContain(
      "prestateTracer is not supported"
    );
  });

  it("stops the sequence when a call's own outcome is unknown", async () => {
    let ethCalls = 0;
    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call") {
        ethCalls += 1;
        // The first call's outcome is unknown, so nothing after it is knowable.
        return ethCalls === 1
          ? Promise.reject(new Error("connection reset"))
          : Promise.resolve(TRUE);
      }
      if (method === "eth_estimateGas") {
        return Promise.resolve("0x5208");
      }
      return Promise.resolve({ post: {} });
    });

    const result = await run();

    expect(result.results).toHaveLength(2);
    expect(result.results[0]).toMatchObject({
      success: false,
      failureKind: "unavailable",
    });
    // Not a decoded revert inherited from state the first call never wrote.
    expect(result.results[1]).toMatchObject({
      success: false,
      failureKind: "unavailable",
    });
    expect(
      (result.results[1] as Record<string, unknown>).revertReason
    ).toBeUndefined();
    expect(result.wouldRevert).toBe(false);
  });

  it("stops the sequence when a call fails validation without reverting", async () => {
    const { makeError } = await import("ethers");
    // eth_call answers, so the call did not revert; the node refuses the gas
    // estimate instead, which classifySimulationError reads as validation.
    const insufficientFunds = makeError(
      "insufficient funds for gas * price + value",
      "INSUFFICIENT_FUNDS",
      { transaction: { from: FROM, to: TOKEN, data: "0x" } }
    );

    let estimates = 0;
    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call") {
        return Promise.resolve(TRUE);
      }
      if (method === "eth_estimateGas") {
        estimates += 1;
        // Only the first call is refused: a second call reaching the node
        // would be answered, so a sequence that did not stop shows up here.
        return estimates === 1
          ? Promise.reject(insufficientFunds)
          : Promise.resolve("0x5208");
      }
      return Promise.resolve({ post: {} });
    });

    const result = await run();

    expect(
      spies.send.mock.calls.filter(([m]) => m === "eth_call")
    ).toHaveLength(1);
    expect(result.results).toHaveLength(2);
    expect(result.results[0]).toMatchObject({
      success: false,
      failureKind: "validation",
    });
    expect(result.results[1]).toMatchObject({
      success: false,
      failureKind: "unavailable",
      wouldRevert: false,
    });
    // Not a revert reason inherited from state the first call never wrote.
    expect(
      (result.results[1] as Record<string, unknown>).revertReason
    ).toBeUndefined();
  });

  it("names the call that could not be simulated in the skipped results", async () => {
    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call") {
        return Promise.reject(new Error("connection reset"));
      }
      if (method === "eth_estimateGas") {
        return Promise.resolve("0x5208");
      }
      return Promise.resolve({ post: {} });
    });

    const result = await run();

    const skipped = String((result.results[1] as { error?: string }).error);
    expect(skipped).toContain("call 1 of the sequence could not be simulated");
    expect(skipped).toContain("connection reset");
  });

  it("keeps simulating later calls after a revert, which leaves no state", async () => {
    const { makeError } = await import("ethers");
    const revertErr = makeError(
      "execution reverted: ERC20: transfer amount exceeds allowance",
      "CALL_EXCEPTION",
      {
        action: "call",
        data: null,
        reason: "ERC20: transfer amount exceeds allowance",
        transaction: { to: TOKEN, data: "0x" },
        invocation: null,
        revert: null,
      }
    );

    let ethCalls = 0;
    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call") {
        ethCalls += 1;
        return ethCalls === 1
          ? Promise.reject(revertErr)
          : Promise.resolve(TRUE);
      }
      if (method === "eth_estimateGas") {
        return Promise.resolve("0x5208");
      }
      return Promise.resolve({ post: {} });
    });

    const result = await run();

    expect(
      spies.send.mock.calls.filter(([m]) => m === "eth_call")
    ).toHaveLength(2);
    expect(result.results[0]).toMatchObject({
      success: false,
      failureKind: "revert",
    });
    expect(result.results[1]).toMatchObject({ success: true });
  });

  it("keeps a node error that is not a missing method as unavailable", async () => {
    spies.send.mockRejectedValue(new Error("connection reset"));

    const result = await run();

    expect(result.mechanism).toBeNull();
    expect(result.results).toHaveLength(2);
    for (const call of result.results) {
      expect(call).toMatchObject({
        success: false,
        failureKind: "unavailable",
      });
    }
    expect(
      spies.send.mock.calls.filter(([m]) => m === "eth_call")
    ).toHaveLength(0);
  });

  it("reports a transport failure on eth_call as unavailable, not a revert (#2542)", async () => {
    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call" || method === "eth_estimateGas") {
        return Promise.reject(new Error("connection reset"));
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    });

    const result = await run();

    expect(result.mechanism).toBe("state-overrides");
    expect(result.wouldRevert).toBe(false);
    expect(result.results[0]).toMatchObject({
      success: false,
      failureKind: "unavailable",
      wouldRevert: false,
    });
  });

  it("still reports an eth_call CALL_EXCEPTION as a revert (#2542)", async () => {
    const { makeError } = await import("ethers");
    const revertErr = makeError(
      "execution reverted: ERC20: transfer amount exceeds allowance",
      "CALL_EXCEPTION",
      {
        action: "call",
        data: null,
        reason: "ERC20: transfer amount exceeds allowance",
        transaction: { to: TOKEN, data: "0x" },
        invocation: null,
        revert: null,
      }
    );

    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call" || method === "eth_estimateGas") {
        return Promise.reject(revertErr);
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    });

    const result = await run();

    expect(result.mechanism).toBe("state-overrides");
    expect(result.wouldRevert).toBe(true);
    expect(result.results[0]).toMatchObject({
      success: false,
      failureKind: "revert",
      wouldRevert: true,
    });
  });
  it("reports a permanent BAD_DATA on eth_call as validation, matching the single-call path (#2542)", async () => {
    const { makeError } = await import("ethers");
    const badData = makeError("could not decode result data", "BAD_DATA", {
      value: "0x1234",
    });

    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call" || method === "eth_estimateGas") {
        return Promise.reject(badData);
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    });

    const result = await run();

    expect(result.mechanism).toBe("state-overrides");
    expect(result.results[0]).toMatchObject({
      success: false,
      failureKind: "validation",
    });
    expect(result.results[0]).toMatchObject({
      error: expect.stringMatching(/^Simulation failed: /),
    });
  });

  it("treats a codeless failover wrapper mentioning 'execution reverted' as unavailable, matching the single-call path (#2542)", async () => {
    // executeWithFailover's failoverError is a plain Error with no ethers
    // code; a genuine CALL_EXCEPTION is rethrown as-is (non-retryable), so a
    // codeless error is a transport outcome even if its text mentions a revert.
    const wrapped = new Error(
      "All RPC endpoints failed: execution reverted (upstream timeout)"
    );

    spies.send.mockImplementation((method: string) => {
      if (method === "eth_simulateV1") {
        return Promise.reject(new Error("method not found"));
      }
      if (method === "eth_call" || method === "eth_estimateGas") {
        return Promise.reject(wrapped);
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    });

    const result = await run();

    expect(result.wouldRevert).toBe(false);
    expect(result.results[0]).toMatchObject({
      success: false,
      failureKind: "unavailable",
      wouldRevert: false,
    });
  });
});

describe("simulateCallSequence validation", () => {
  it("reaches no node when one call cannot be encoded", async () => {
    const result = await run([
      APPROVE_THEN_DEPOSIT[0],
      {
        contractAddress: VAULT,
        abi: VAULT_ABI,
        functionName: "withdraw",
        functionArgs: "[]",
      },
    ]);

    expect(spies.send).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.mechanism).toBeNull();
    expect(result.results[1]).toMatchObject({
      success: false,
      revertReason: "Function withdraw not found in ABI",
    });
    expect(result.results[0]).toMatchObject({
      success: false,
      failureKind: "unavailable",
    });
  });

  it("applies the stablecoin ceiling per call, as the broadcast does", async () => {
    spies.supportedTokensLookup.mockResolvedValue([
      {
        tokenAddress: TOKEN,
        decimals: 6,
        symbol: "USDC",
        isStablecoin: true,
      },
    ]);

    const result = await run([
      {
        contractAddress: TOKEN,
        abi: JSON.stringify([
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
        ]),
        functionName: "transfer",
        // 1,000,000 USDC, far over the 100 USD per-transaction ceiling.
        functionArgs: JSON.stringify([VAULT, "1000000000000"]),
      },
    ]);

    expect(spies.send).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error).toContain("USDC");
  });

  it("reads the chain's token list once for the whole sequence", async () => {
    spies.send.mockResolvedValueOnce([
      {
        calls: [
          { status: "0x1", gasUsed: "0x1", returnData: TRUE },
          { status: "0x1", gasUsed: "0x1", returnData: TRUE },
          { status: "0x1", gasUsed: "0x1", returnData: TRUE },
        ],
      },
    ]);

    await run([
      APPROVE_THEN_DEPOSIT[0],
      APPROVE_THEN_DEPOSIT[0],
      APPROVE_THEN_DEPOSIT[0],
    ]);

    expect(spies.supportedTokensLookup).toHaveBeenCalledTimes(1);
  });

  it("refuses an empty sequence and one that is too long", async () => {
    expect((await run([])).error).toContain("at least one call");
    const tooMany = Array.from({ length: 11 }, () => APPROVE_THEN_DEPOSIT[0]);
    expect((await run(tooMany)).error).toContain("at most 10");
  });
});
