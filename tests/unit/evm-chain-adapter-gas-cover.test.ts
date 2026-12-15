import type { ethers } from "ethers";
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

const mockCheckGasCover = vi.fn();
vi.mock("@/lib/web3/gas-preflight", () => ({
  checkGasCover: (...args: unknown[]) => mockCheckGasCover(...args),
}));

import type { RpcProviderManager } from "@/lib/rpc/providers";
import { EvmChainAdapter } from "@/lib/web3/chain-adapter/evm";
import type { GasOverrides } from "@/lib/web3/chain-adapter/types";
import { isPreBroadcastNetworkError } from "@/lib/web3/submit-signed";

const SIGNER = "0x2c9F694183A4240B6431771F6c714a8106179dF5";
const TARGET = "0x779877A7B0D9E8603169DdbD7836e478b4624789";
const ABI = ["function run(uint256 id)"];
const GAS = {
  gasLimit: BigInt(70_000),
  maxFeePerGas: BigInt(2_000_000_000),
  maxPriorityFeePerGas: BigInt(1_000_000),
};
const SHORT = "insufficient funds for gas * price + value: have 0 ETH";
const TEMPO_CHAIN_ID = 4217;

const mockGetNextNonce = vi.fn();
const SESSION = {} as never;

function setup(chainId = 1): {
  adapter: EvmChainAdapter;
  signer: ethers.Signer;
  rpcManager: RpcProviderManager;
} {
  const adapter = new EvmChainAdapter(
    chainId,
    { getGasConfig: vi.fn().mockResolvedValue(GAS) } as never,
    { getNextNonce: mockGetNextNonce } as never
  );
  const signer = {
    getAddress: vi.fn().mockResolvedValue(SIGNER),
    provider: {},
  } as unknown as ethers.Signer;
  const provider = {
    call: () => Promise.resolve("0x"),
    estimateGas: () => Promise.resolve(BigInt(50_000)),
    getBlock: () =>
      Promise.resolve({ number: 1, gasLimit: BigInt(30_000_000) }),
  };
  const rpcManager = {
    executeWithFailover: (fn: (p: unknown) => unknown) =>
      Promise.resolve().then(() => fn(provider)),
    hasPrivateRelayPrimary: () => false,
  } as unknown as RpcProviderManager;
  return { adapter, signer, rpcManager };
}

function contractCall(
  chainId = 1,
  value?: bigint,
  gasOverrides: GasOverrides = {}
): Promise<unknown> {
  const { adapter, signer, rpcManager } = setup(chainId);
  return adapter.executeContractCall(
    signer,
    { contractAddress: TARGET, abi: ABI, functionKey: "run", args: [5], value },
    SESSION,
    { gasOverrides, rpcManager }
  );
}

function plainSend(): Promise<unknown> {
  const { adapter, signer, rpcManager } = setup();
  return adapter.sendTransaction(
    signer,
    { to: TARGET, value: BigInt(9) },
    SESSION,
    { gasOverrides: {}, rpcManager }
  );
}

describe("EvmChainAdapter gas cover before signing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetNextNonce.mockReturnValue(7);
    mockSubmit.mockRejectedValue(new Error("stop after submit"));
  });

  it("refuses a contract call the wallet cannot pay for, unsigned and unsent", async () => {
    mockCheckGasCover.mockResolvedValue({ ok: false, message: SHORT });
    const error = await contractCall().catch((e: unknown) => e);
    expect(isPreBroadcastNetworkError(error)).toBe(true);
    expect((error as Error).message).toBe(SHORT);
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(mockGetNextNonce).not.toHaveBeenCalled();
    expect(mockCheckGasCover).toHaveBeenCalledWith(expect.anything(), {
      chainId: 1,
      holder: SIGNER,
      gasLimit: GAS.gasLimit,
      maxFeePerGas: GAS.maxFeePerGas,
      valueWei: BigInt(0),
      authorSet: { gasLimit: false, maxFee: false, priorityFee: false },
    });
  });

  it("checks a plain send with its value, and refuses it unsent", async () => {
    mockCheckGasCover.mockResolvedValue({ ok: false, message: SHORT });
    const error = await plainSend().catch((e: unknown) => e);
    expect(isPreBroadcastNetworkError(error)).toBe(true);
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(mockGetNextNonce).not.toHaveBeenCalled();
    expect(mockCheckGasCover).toHaveBeenCalledWith(expect.anything(), {
      chainId: 1,
      holder: SIGNER,
      gasLimit: GAS.gasLimit,
      maxFeePerGas: GAS.maxFeePerGas,
      valueWei: BigInt(9),
      authorSet: { gasLimit: false, maxFee: false, priorityFee: false },
    });
  });

  it("tells the check which gas fields the author set and that bind", async () => {
    mockCheckGasCover.mockResolvedValue({ ok: true });
    const authorSet = async (gasOverrides: GasOverrides): Promise<unknown> => {
      mockCheckGasCover.mockClear();
      await contractCall(1, undefined, gasOverrides).catch(() => undefined);
      return mockCheckGasCover.mock.calls[0]?.[1]?.authorSet;
    };
    // The cap set the fee (GAS.maxFeePerGas): worth lowering.
    expect(await authorSet({ maxFeeOverride: GAS.maxFeePerGas })).toEqual({
      gasLimit: false,
      maxFee: true,
      priorityFee: false,
    });
    // A cap above the fee changes nothing when lowered a little.
    expect(await authorSet({ maxFeeOverride: BigInt(9e18) })).toEqual({
      gasLimit: false,
      maxFee: false,
      priorityFee: false,
    });
    expect(await authorSet({ gasLimitOverride: BigInt(80_000) })).toEqual({
      gasLimit: true,
      maxFee: false,
      priorityFee: false,
    });
    // A tip the author set, under a cap that did not set the fee.
    expect(
      await authorSet({
        priorityFeeOverride: BigInt(100),
        maxFeeOverride: BigInt(9e18),
      })
    ).toEqual({ gasLimit: false, maxFee: false, priorityFee: true });
    expect(
      await authorSet({
        priorityFeeOverride: BigInt(100),
        maxFeeOverride: GAS.maxFeePerGas,
      })
    ).toEqual({ gasLimit: false, maxFee: true, priorityFee: false });
    // A Gas Limit below 1 means "not fixed": nothing to lower.
    expect(await authorSet({ gasLimitOverride: BigInt(0) })).toEqual({
      gasLimit: false,
      maxFee: false,
      priorityFee: false,
    });
    // A 1x multiplier is the floor: nothing to lower.
    expect(await authorSet({ multiplierOverride: 1 })).toEqual({
      gasLimit: false,
      maxFee: false,
      priorityFee: false,
    });
    expect(await authorSet({ multiplierOverride: 3 })).toEqual({
      gasLimit: true,
      maxFee: false,
      priorityFee: false,
    });
  });

  it("checks a payable contract call with its value", async () => {
    mockCheckGasCover.mockResolvedValue({ ok: true });
    await contractCall(1, BigInt(11)).catch(() => undefined);
    expect(mockCheckGasCover.mock.calls[0]?.[1]).toMatchObject({
      holder: SIGNER,
      valueWei: BigInt(11),
    });
  });

  it("sends when the wallet covers the gas", async () => {
    mockCheckGasCover.mockResolvedValue({ ok: true });
    await contractCall().catch(() => undefined);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit.mock.calls[0]?.[1]).toMatchObject({ nonce: 7 });
  });

  it("skips the check on Tempo, which pays fees in a token", async () => {
    await contractCall(TEMPO_CHAIN_ID).catch(() => undefined);
    expect(mockCheckGasCover).not.toHaveBeenCalled();
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });
});
