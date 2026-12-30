import { AbiCoder, Interface, id } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

const WALLET = `0x${"11".repeat(20)}`;
const SAFE = `0x${"22".repeat(20)}`;
const TO = `0x${"33".repeat(20)}`;
const TOKEN = `0x${"44".repeat(20)}`;
const GWEI = BigInt(10) ** BigInt(9);
const ETH = BigInt(10) ** BigInt(18);
// More decimals than the wallet page shows.
const TOKEN_BALANCE = BigInt("1234567890123456789");
const SAFE_BALANCE = BigInt("5555555555555555555");

const mocks = vi.hoisted(() => ({
  sendTransaction: vi.fn(),
  safeCall: vi.fn(),
  safeNative: vi.fn(),
  rows: [] as unknown[][],
  recordAuditEvent: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => ({ user: { id: "u" } }) } },
}));
vi.mock("@/lib/middleware/org-context", () => ({
  getActiveOrgId: () => "org",
}));
vi.mock("@/lib/middleware/authorize-action", () => ({
  authorizeAction: async () => ({ ok: true }),
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => mocks.rows.shift() }),
      }),
    }),
  },
}));
vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: mocks.recordAuditEvent,
}));
vi.mock("@/lib/metrics/instrumentation/safe", () => ({
  recordSafeWithdraw: vi.fn(),
}));
vi.mock("@/lib/safe/execute-as-safe", () => ({
  executeContractCallAsSafe: mocks.safeCall,
  executeNativeTransferAsSafe: mocks.safeNative,
}));
vi.mock("@/lib/rpc/engine", () => ({
  RpcPurpose: { WRITE: "write" },
  RpcRouteError: class extends Error {},
  rpcScopeForOrganization: () => ({}),
  rpc: {
    evm: async () => ({
      manager: { resolveActiveRpcUrl: async () => undefined },
    }),
  },
}));
vi.mock("@/lib/web3/transaction-manager", () => ({
  withNonceSession: (
    _context: unknown,
    _wallet: string,
    run: (session: object) => Promise<unknown>
  ) => run({}),
}));
vi.mock("@/lib/web3/nonce-manager", () => ({
  getNonceManager: () => ({
    getNextNonce: () => 7,
    recordTransaction: vi.fn(),
    confirmTransaction: vi.fn(),
  }),
}));
vi.mock("@/lib/web3/gas-strategy", () => ({
  getGasStrategy: () => ({
    getGasConfig: async (_: unknown, gas: bigint) => ({
      gasLimit: gas * BigInt(2),
      maxFeePerGas: BigInt(12_000_000_000),
      maxPriorityFeePerGas: BigInt(1_000_000_000),
    }),
  }),
}));

const uint = (value: bigint): string =>
  AbiCoder.defaultAbiCoder().encode(["uint256"], [value]);
const selector = (signature: string): string => id(signature).slice(0, 10);
const REPLIES: Record<string, string> = {
  [selector("balanceOf(address)")]: uint(TOKEN_BALANCE),
  [selector("decimals()")]: uint(BigInt(18)),
  [selector("getL1FeeUpperBound(uint256)")]: uint(BigInt(1000)),
  [selector("getOperatorFee(uint256)")]: uint(BigInt(10)),
};
const provider = {
  call: async ({ data }: { data: string }) =>
    data.startsWith(selector("balanceOf(address)")) &&
    data.endsWith(SAFE.slice(2))
      ? uint(SAFE_BALANCE)
      : REPLIES[data.slice(0, 10)],
  estimateGas: async () => BigInt(50_000),
  getBlock: async () => ({ baseFeePerGas: BigInt(8) * GWEI }),
  getBalance: async () => ETH,
  getTransactionReceipt: async () => ({
    hash: "0xh",
    status: 1,
    logs: [],
    confirmations: async () => 1,
  }),
};
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWalletAddress: async () => WALLET,
  initializeWalletSigner: async () => ({
    provider,
    call: provider.call,
    estimateGas: provider.estimateGas,
    getAddress: async () => WALLET,
    sendTransaction: mocks.sendTransaction,
  }),
}));

import { POST } from "@/app/api/user/wallet/withdraw/route";

const erc20 = new Interface(["function transfer(address to, uint256 amount)"]);

async function withdraw(chainId: number, extra: object = {}): Promise<number> {
  mocks.rows = [
    [{ chainId, name: "Chain" }],
    [{ id: "s", chainId, safeAddress: SAFE, status: "deployed" }],
  ];
  const response = await POST(
    new Request("http://localhost/api/user/wallet/withdraw", {
      method: "POST",
      body: JSON.stringify({ chainId, recipient: TO, fromMax: true, ...extra }),
    })
  );
  return response.status;
}

const tokensSent = (): bigint =>
  erc20.decodeFunctionData(
    "transfer",
    mocks.sendTransaction.mock.lastCall?.[0].data
  )[1];

describe("withdrawing everything", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const sent = { hash: "0xh", wait: async () => ({ hash: "0xh" }) };
    mocks.sendTransaction.mockResolvedValue(sent);
    mocks.safeCall.mockResolvedValue({ hash: "0xh" });
    mocks.safeNative.mockResolvedValue({ hash: "0xh" });
  });

  it("sends the exact token balance, not the rounded one", async () => {
    expect(await withdraw(1, { tokenAddress: TOKEN })).toBe(200);
    expect(tokensSent()).toBe(TOKEN_BALANCE);
    expect(mocks.recordAuditEvent.mock.lastCall?.[0].after).toMatchObject({
      amount: "max",
      amountRaw: TOKEN_BALANCE.toString(),
    });
  });

  it("keeps the fee back in a token that pays it", async () => {
    expect(await withdraw(4217, { tokenAddress: TOKEN })).toBe(200);
    // 100,000 gas at 12 gwei, in millionths.
    expect(tokensSent()).toBe(TOKEN_BALANCE - BigInt(1200));
  });

  it.each([
    [1, BigInt(0)],
    [8453, BigInt(2010)],
  ])("keeps every fee back in the coin on chain %i", async (chain, extra) => {
    expect(await withdraw(chain)).toBe(200);
    // 55,000 gas at 9 + 1 gwei.
    expect(mocks.sendTransaction.mock.lastCall?.[0].value).toBe(
      ETH - BigInt(55_000) * BigInt(10) * GWEI - extra
    );
  });

  it("empties a Safe: the main wallet pays its fee", async () => {
    expect(await withdraw(4217, { tokenAddress: TOKEN, safeId: "s" })).toBe(
      200
    );
    expect(mocks.safeCall.mock.lastCall?.[1].args).toEqual([TO, SAFE_BALANCE]);
    expect(mocks.recordAuditEvent.mock.lastCall?.[0].after.amountRaw).toBe(
      SAFE_BALANCE.toString()
    );
    expect(await withdraw(8453, { safeId: "s" })).toBe(200);
    expect(mocks.safeNative.mock.lastCall?.[1].amount).toBe(ETH);
  });
});
