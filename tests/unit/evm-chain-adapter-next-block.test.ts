import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/db/schema", () => ({ explorerConfigs: {} }));
vi.mock("drizzle-orm", () => ({ eq: () => ({}) }));
vi.mock("@/lib/explorer", () => ({
  getAddressUrl: () => "",
  getTransactionUrl: () => "",
}));
vi.mock("@/keeperhub-executor/lib/broadcast-marker", () => ({
  markBroadcast: vi.fn(),
}));

const mockSubmit = vi.fn();
vi.mock("@/lib/web3/submit-signed", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/submit-signed")>()),
  submitSignedTransactionWithFailover: (...args: unknown[]) =>
    mockSubmit(...args),
}));

// The gas-cover check before signing is tested in evm-chain-adapter-gas-cover.
const mockCheckGasCover = vi.fn();
vi.mock("@/lib/web3/gas-preflight", () => ({
  checkGasCover: (...args: unknown[]) => mockCheckGasCover(...args),
}));

const mockSimulate = vi.fn();
vi.mock("@/lib/web3/next-block-simulation", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/web3/next-block-simulation")
  >()),
  simulateSendAtNextBlock: (...args: unknown[]) => mockSimulate(...args),
}));

import type { RpcProviderManager } from "@/lib/rpc/providers";
import { EvmChainAdapter } from "@/lib/web3/chain-adapter/evm";

const CHAIN_ID = 1;
const SIGNER = "0x2c9F694183A4240B6431771F6c714a8106179dF5";
const TARGET = "0x779877A7B0D9E8603169DdbD7836e478b4624789";
const ABI = ["function run(uint256 id)"];
const SIMULATION = {
  mode: "next-block",
  baseBlock: 100,
  assumedBlockNumber: 101,
  assumedTimestamp: 1_000_012,
  rpcMethod: "eth_estimateGas+blockOverrides",
};
const RECEIPT = {
  hash: "0xtxhash",
  gasUsed: BigInt(46_000),
  effectiveGasPrice: BigInt(1_000_000_000),
  blockNumber: 101,
};

function setup(): {
  adapter: EvmChainAdapter;
  getGasConfig: ReturnType<typeof vi.fn>;
  signer: ethers.Signer;
  rpcManager: RpcProviderManager;
  executeWithFailover: ReturnType<typeof vi.fn>;
} {
  const getGasConfig = vi.fn().mockResolvedValue({
    gasLimit: BigInt(70_000),
    maxFeePerGas: BigInt(2_000_000_000),
    maxPriorityFeePerGas: BigInt(1_000_000),
  });
  const adapter = new EvmChainAdapter(
    CHAIN_ID,
    { getGasConfig } as never,
    { getNextNonce: vi.fn().mockReturnValue(7) } as never
  );
  const executeWithFailover = vi.fn();
  const signer = {
    getAddress: vi.fn().mockResolvedValue(SIGNER),
    provider: {},
  } as unknown as ethers.Signer;
  return {
    adapter,
    getGasConfig,
    signer,
    rpcManager: {
      executeWithFailover,
      hasPrivateRelayPrimary: () => false,
    } as unknown as RpcProviderManager,
    executeWithFailover,
  };
}

describe("EvmChainAdapter.executeContractCall at the next block", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSimulate.mockResolvedValue({
      gasEstimate: BigInt(46_097),
      simulation: SIMULATION,
    });
    mockSubmit.mockResolvedValue({ hash: "0xtxhash", response: {} });
    mockCheckGasCover.mockResolvedValue({ ok: true });
  });

  it("simulates against the next block, sends with that estimate and reports it", async () => {
    const { adapter, getGasConfig, signer, rpcManager, executeWithFailover } =
      setup();
    const confirm = vi
      .spyOn(
        EvmChainAdapter.prototype as unknown as {
          confirmTransaction: () => Promise<unknown>;
        },
        "confirmTransaction"
      )
      .mockResolvedValue(RECEIPT);

    const receipt = await adapter.executeContractCall(
      signer,
      { contractAddress: TARGET, abi: ABI, functionKey: "run", args: [5] },
      {} as never,
      {
        gasOverrides: {},
        rpcManager,
        simulation: { timestampOffsetSec: 12 },
      }
    );

    const data = new ethers.Interface(ABI).encodeFunctionData("run", [5]);
    expect(mockSimulate).toHaveBeenCalledWith(
      rpcManager,
      expect.objectContaining({
        chainId: CHAIN_ID,
        tx: { from: SIGNER, to: TARGET, data, value: undefined },
        options: { timestampOffsetSec: 12 },
        gasLimit: undefined,
      })
    );
    // No staticCall or estimate at `latest` on this path.
    expect(executeWithFailover).not.toHaveBeenCalled();
    expect(getGasConfig.mock.calls[0]?.[1]).toBe(BigInt(46_097));
    expect(mockSubmit.mock.calls[0]?.[1]).toMatchObject({
      to: TARGET,
      data,
      nonce: 7,
      gasLimit: BigInt(70_000),
      chainId: CHAIN_ID,
    });
    expect(receipt).toEqual({ ...RECEIPT, simulation: SIMULATION });
    confirm.mockRestore();
  });

  it("still runs the next-block check with a fixed Gas Limit, and fills the send report", async () => {
    const { adapter, getGasConfig, signer, rpcManager, executeWithFailover } =
      setup();
    const sendReport = {};
    const confirm = vi
      .spyOn(
        EvmChainAdapter.prototype as unknown as {
          confirmTransaction: () => Promise<unknown>;
        },
        "confirmTransaction"
      )
      .mockResolvedValue(RECEIPT);

    await adapter.executeContractCall(
      signer,
      { contractAddress: TARGET, abi: ABI, functionKey: "run", args: [5] },
      {} as never,
      {
        gasOverrides: { gasLimitOverride: BigInt(90_000) },
        rpcManager,
        simulation: { timestampOffsetSec: 12 },
        sendReport,
      }
    );

    // The estimate with block overrides is the revert check: never skipped,
    // and it gets the limit so a limit below the estimate fails before sending.
    expect(mockSimulate).toHaveBeenCalledTimes(1);
    expect(mockSimulate.mock.calls[0]?.[1]).toMatchObject({
      gasLimit: BigInt(90_000),
    });
    expect(executeWithFailover).not.toHaveBeenCalled();
    expect(getGasConfig.mock.calls[0]?.[4]).toBe(BigInt(90_000));
    expect(mockSubmit.mock.calls[0]?.[3]).toBe(sendReport);
    confirm.mockRestore();
  });

  it("sends to block builders and reports the broadcast only at the next block", async () => {
    const { adapter, signer, rpcManager } = setup();
    const confirm = vi
      .spyOn(
        EvmChainAdapter.prototype as unknown as {
          confirmTransaction: () => Promise<unknown>;
        },
        "confirmTransaction"
      )
      .mockResolvedValue(RECEIPT);
    const broadcast = {
      broadcastAt: "2026-11-25T17:42:05.000Z",
      via: "primary",
      builders: [{ name: "titan", accepted: true }],
    };
    mockSubmit.mockResolvedValue({ hash: "0xtxhash", response: {}, broadcast });
    const builderRpcUrls = { titan: "https://titan.example" };

    const receipt = await adapter.executeContractCall(
      signer,
      { contractAddress: TARGET, abi: ABI, functionKey: "run", args: [5] },
      {} as never,
      { gasOverrides: {}, rpcManager, simulation: {}, builderRpcUrls }
    );

    expect(mockSubmit.mock.calls[0]?.[4]).toEqual({ builderRpcUrls });
    expect(receipt).toEqual({ ...RECEIPT, simulation: SIMULATION, broadcast });
    confirm.mockRestore();
  });

  it("does not send to block builders without next-block simulation", async () => {
    const { adapter, signer, rpcManager, executeWithFailover } = setup();
    executeWithFailover.mockResolvedValue(BigInt(46_000));
    const confirm = vi
      .spyOn(
        EvmChainAdapter.prototype as unknown as {
          confirmTransaction: () => Promise<unknown>;
        },
        "confirmTransaction"
      )
      .mockResolvedValue(RECEIPT);

    await adapter.executeContractCall(
      signer,
      { contractAddress: TARGET, abi: ABI, functionKey: "run", args: [5] },
      {} as never,
      {
        gasOverrides: {},
        rpcManager,
        builderRpcUrls: { titan: "https://titan.example" },
      }
    );

    expect(mockSubmit.mock.calls[0]?.[4]).toEqual({});
    confirm.mockRestore();
  });

  it("tags a failure after the check passed with the predicted block", async () => {
    const { adapter, signer, rpcManager } = setup();
    mockSubmit.mockRejectedValue(new Error("nonce too low"));

    const error = await adapter
      .executeContractCall(
        signer,
        { contractAddress: TARGET, abi: ABI, functionKey: "run", args: [5] },
        {} as never,
        { gasOverrides: {}, rpcManager, simulation: {} }
      )
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      message: "nonce too low",
      nextBlockSimulation: SIMULATION,
    });
  });

  it("leaves a next-block send's gas to the chain: it cannot wait to confirm", async () => {
    const { adapter, signer, rpcManager } = setup();

    await adapter
      .executeContractCall(
        signer,
        { contractAddress: TARGET, abi: ABI, functionKey: "run", args: [5] },
        {} as never,
        { gasOverrides: {}, rpcManager, simulation: {} }
      )
      .catch(() => undefined);

    expect(mockCheckGasCover).not.toHaveBeenCalled();
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the next-block simulation reverts", async () => {
    const { adapter, signer, rpcManager } = setup();
    mockSimulate.mockRejectedValue(
      Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION" })
    );

    await expect(
      adapter.executeContractCall(
        signer,
        { contractAddress: TARGET, abi: ABI, functionKey: "run", args: [5] },
        {} as never,
        { gasOverrides: {}, rpcManager, simulation: {} }
      )
    ).rejects.toMatchObject({ code: "CALL_EXCEPTION" });
    expect(mockSubmit).not.toHaveBeenCalled();
  });
});
