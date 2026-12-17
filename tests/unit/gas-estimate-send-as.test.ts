import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  resolveOrganizationId: vi.fn().mockResolvedValue({
    organizationId: "org-1",
    authMethod: "oauth",
    apiKeyId: null,
    scope: "mcp:read",
  }),
}));
vi.mock("@/lib/middleware/require-scope", () => ({
  requireScope: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: vi
    .fn()
    .mockResolvedValue("0x1111111111111111111111111111111111111111"),
}));
const estimateGas = vi.hoisted(() => vi.fn());
const evm = vi.hoisted(() => vi.fn());
vi.mock("@/lib/rpc/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rpc/engine")>();
  return { ...actual, rpc: { ...actual.rpc, evm } };
});

vi.mock("@/lib/safe/signer-resolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/safe/signer-resolver")>()),
  resolveSignerForNode: vi.fn().mockResolvedValue({ kind: "eoa" }),
}));

import { POST } from "@/app/api/gas/estimate/route";
import { PrivateRelayUnavailableError } from "@/lib/rpc/providers";

function estimate(actionSlug: string, config: Record<string, unknown>) {
  return POST(
    new Request("http://localhost/api/gas/estimate", {
      method: "POST",
      body: JSON.stringify({ chainId: 1, actionSlug, config }),
    })
  );
}

// An engine client over a manager; role "private" means the route is on the relay.
function client(manager: unknown, role: "private" | "primary" = "private") {
  return {
    manager,
    route: {
      chain: { chainId: 1, name: "Ethereum" },
      primary: { role },
      ownRpcOnly: false,
    },
  };
}

const TRANSFER = {
  recipientAddress: "0x2222222222222222222222222222222222222222",
  amount: "1",
};

beforeEach(() => {
  evm.mockReset();
  evm.mockResolvedValue(
    client({
      hasPrivateRelayPrimary: () => true,
      assertPrivateRelayChain: () => Promise.resolve(),
      executeWithFailover: (fn: (provider: unknown) => unknown) =>
        fn({ estimateGas }),
    })
  );
  estimateGas.mockResolvedValue(BigInt(21_000));
});

describe("editor gas estimate and Send as", () => {
  it("estimates through the relay when Send as is Private relay", async () => {
    const response = await estimate("transfer-funds", {
      ...TRANSFER,
      sendMode: "private-relay",
    });
    expect(response.status).toBe(200);
    expect(evm.mock.calls[0]?.[2]).toEqual({
      purpose: "write",
      privateMempool: { strict: true },
    });
  });

  it("uses the regular RPC for a normal send", async () => {
    await estimate("transfer-funds", TRANSFER);
    expect(evm.mock.calls[0]?.[2]).toEqual({ purpose: "write" });
  });

  it("says why when the network has no relay", async () => {
    // Only an explicit sendMode is refused there; the old flag alone estimates publicly.
    evm.mockRejectedValue(new PrivateRelayUnavailableError("no relay here"));
    const response = await estimate("transfer-funds", {
      ...TRANSFER,
      sendMode: "private-relay",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "no relay here" });
  });

  it("reads token decimals on the public RPC before, not inside, the relay's failover", async () => {
    const order: string[] = [];
    const relay = {
      hasPrivateRelayPrimary: () => true,
      assertPrivateRelayChain: () => Promise.resolve(),
      executeWithFailover: (fn: (provider: unknown) => unknown) => {
        order.push("relay");
        return fn({ estimateGas });
      },
    };
    const reads = {
      hasPrivateRelayPrimary: () => false,
      executeWithFailover: () => {
        order.push("public read");
        return Promise.resolve(6);
      },
    };
    evm
      .mockResolvedValueOnce(client(relay))
      .mockResolvedValueOnce(client(reads, "primary"));

    const response = await estimate("transfer-token", {
      ...TRANSFER,
      tokenConfig: JSON.stringify({
        customToken: { address: "0x3333333333333333333333333333333333333333" },
      }),
      sendMode: "private-relay",
    });

    expect(response.status).toBe(200);
    expect(order).toEqual(["public read", "relay"]);
  });

  it("estimates an old Batch Write Contract flag through the relay, as it runs", async () => {
    estimateGas.mockClear();
    const poke = JSON.stringify([
      {
        type: "function",
        name: "poke",
        inputs: [],
        outputs: [],
        stateMutability: "nonpayable",
      },
    ]);
    const response = await estimate("batch-write-contract", {
      calls: JSON.stringify([
        {
          contractAddress: "0x3333333333333333333333333333333333333333",
          abi: poke,
          abiFunction: "poke",
          args: [],
        },
      ]),
      usePrivateMempool: true,
    });
    expect(evm.mock.calls[0]?.[2]).toEqual({
      purpose: "write",
      privateMempool: { strict: true },
    });
    expect(response.status).toBe(200);
    expect(estimateGas).toHaveBeenCalledOnce();
  });

  it("refuses the relay on Batch Write Contract without any RPC", async () => {
    const response = await estimate("batch-write-contract", {
      calls: "[]",
      sendMode: "private-relay",
    });
    expect(response.status).toBe(400);
    expect(evm).not.toHaveBeenCalled();
  });
});
