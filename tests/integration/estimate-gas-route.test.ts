import { AbiCoder, Interface, id } from "ethers";
import { beforeEach, expect, it, vi } from "vitest";

const WALLET = `0x${"11".repeat(20)}`;
const TO = `0x${"33".repeat(20)}`;
const TOKEN = `0x${"44".repeat(20)}`;
const BALANCE = BigInt("1234567890123456789");
const erc20 = new Interface(["function transfer(address to, uint256 amount)"]);
const uint = (value: bigint): string =>
  AbiCoder.defaultAbiCoder().encode(["uint256"], [value]);
const is = (data: string, signature: string): boolean =>
  data.startsWith(id(signature).slice(0, 10));

const { estimateGas } = vi.hoisted(() => ({ estimateGas: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: async () => ({ user: { id: "u" } }),
      getActiveMember: async () => ({ role: "owner" }),
    },
  },
}));
vi.mock("@/lib/middleware/org-context", () => ({
  getActiveOrgId: () => "org",
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ symbol: "ETH" }] }),
      }),
    }),
  },
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: async () => WALLET,
}));
vi.mock("@/lib/web3/gas-strategy", () => ({
  getGasStrategy: () => ({
    getGasConfig: async () => ({
      gasLimit: BigInt(1000),
      maxFeePerGas: BigInt(3),
      maxPriorityFeePerGas: BigInt(1),
    }),
  }),
}));
vi.mock("@/lib/rpc/engine", () => ({
  RpcRouteError: class extends Error {},
  rpcScopeForOrganization: () => ({}),
  rpc: {
    evm: async () => {
      const provider = {
        estimateGas,
        call: async ({ data }: { data: string }) => {
          if (is(data, "balanceOf(address)")) {
            return uint(BALANCE);
          }
          return uint(
            is(data, "getOperatorFee(uint256)") ? BigInt(7) : BigInt(50)
          );
        },
      };
      return {
        manager: {
          getProvider: () => provider,
          executeWithFailover: (run: (p: unknown) => Promise<unknown>) =>
            run(provider),
        },
      };
    },
  },
}));

import { POST } from "@/app/api/user/wallet/estimate-gas/route";

async function estimate(chainId: number, extra: object) {
  const response = await POST(
    new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ chainId, recipient: TO, ...extra }),
    })
  );
  return { status: response.status, ...(await response.json()) };
}

beforeEach(() => {
  estimateGas.mockReset();
  estimateGas.mockResolvedValue(BigInt(500));
});

it.each([
  [1, "3000"],
  // Twice the Ethereum fee, and the operator's.
  [8453, "3107"],
])("names every fee on chain %i", async (chainId, gasCostWei) => {
  expect(await estimate(chainId, { amount: "1" })).toMatchObject({
    status: 200,
    gasCostWei,
  });
});

it.each([
  ["the exact balance", 1, BALANCE],
  ["one unit where the token pays the fee", 4217, BigInt(1)],
])("after Max on a token it estimates %s", async (_, chainId, expected) => {
  const result = await estimate(chainId, {
    amount: "9999",
    fromMax: true,
    tokenAddress: TOKEN,
  });
  expect(result.status).toBe(200);
  const { data } = estimateGas.mock.calls[0][0];
  expect(erc20.decodeFunctionData("transfer", data)[1]).toBe(expected);
});
