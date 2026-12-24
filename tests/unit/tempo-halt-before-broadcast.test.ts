import { AbiCoder } from "ethers";
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ halt: vi.fn(), sent: vi.fn(), sign: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/execute/org-halt-gate", () => ({
  orgHaltRefusal: (...args: unknown[]) => Promise.resolve(h.halt(...args)),
}));
vi.mock("@/lib/execute/stablecoin-cap", () => ({
  checkStablecoinCalldataBatch: () => Promise.resolve({ kind: "allowed" }),
}));
vi.mock("@/lib/safe/signer-resolver", () => ({
  resolveSignerMode: () => Promise.resolve({ kind: "eoa" }),
  SIGNER_MODE: { EOA: "eoa" },
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWallet: () =>
    Promise.resolve({
      walletAddress: "0x2222222222222222222222222222222222222222",
      turnkeySubOrgId: "sub-1",
    }),
}));
vi.mock("@/lib/turnkey/turnkey-client", () => ({
  getTurnkeySignerConfig: () => ({ client: { signRawPayload: h.sign } }),
}));
vi.mock("@/lib/web3/gas-strategy", () => ({
  getGasStrategy: () => ({
    getGasConfig: () =>
      Promise.resolve({
        gasLimit: BigInt(100_000),
        maxFeePerGas: BigInt(2),
        maxPriorityFeePerGas: BigInt(1),
      }),
  }),
}));
vi.mock("@/lib/rpc/engine", async (importOriginal) => {
  const provider = {
    call: () =>
      Promise.resolve(AbiCoder.defaultAbiCoder().encode(["uint64"], [0])),
    estimateGas: () => Promise.resolve(BigInt(50_000)),
    send: h.sent,
  };
  const manager = {
    getProvider: () => provider,
    executeWithFailover: (run: (p: unknown) => unknown) => run(provider),
  };
  return {
    ...(await importOriginal<typeof import("@/lib/rpc/engine")>()),
    rpc: { evm: () => Promise.resolve({ manager }) },
  };
});

import { rpcScopeForOrganization } from "@/lib/rpc/engine";
import { signAndBroadcastTempoTx } from "@/plugins/tempo/steps/tempo-tx-core";

const TOKEN = "0x20c0000000000000000000000000000000000001" as const;
const send = () =>
  signAndBroadcastTempoTx({
    organizationId: "org-1",
    rpcScope: rpcScopeForOrganization("org-1"),
    chainId: 4217,
    feeToken: TOKEN,
    calls: [{ to: TOKEN, data: "0x12345678" }],
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.sent.mockRejectedValue(new Error("reached the node"));
  h.sign.mockResolvedValue({
    activity: {
      status: "ACTIVITY_STATUS_COMPLETED",
      result: {
        signRawPayloadResult: {
          r: "11".repeat(32),
          s: "22".repeat(32),
          v: "00",
        },
      },
    },
  });
});

it("a halt that lands while the payment is being signed still stops it", async () => {
  await expect(send()).rejects.toThrow("reached the node");
  expect(h.sent).toHaveBeenCalledTimes(1);

  h.sent.mockClear();
  h.sign.mockClear();
  h.halt.mockReturnValueOnce(undefined).mockReturnValueOnce({
    success: false,
    error: "halted",
    errorClass: "user",
  });
  await expect(send()).rejects.toThrow("halted");
  expect(h.sign).toHaveBeenCalledTimes(1);
  expect(h.sent).not.toHaveBeenCalled();
});
