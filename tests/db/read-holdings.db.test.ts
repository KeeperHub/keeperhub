import "dotenv/config";
import { JsonRpcProvider } from "ethers";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { assertTestDatabase } from "../utils/assert-test-database";

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");
const { evm, solana } = vi.hoisted(() => ({ evm: vi.fn(), solana: vi.fn() }));
vi.mock("@/lib/rpc/engine", async (original) => ({
  ...(await original<typeof import("@/lib/rpc/engine")>()),
  rpc: { evm, solana },
}));

vi.mock("@/lib/rpc/solana-chains", async (original) => ({
  ...(await original<typeof import("@/lib/rpc/solana-chains")>()),
  SOLANA_GENESIS_HASHES: { 990005: "genesis" },
}));

const { getGasConfig } = vi.hoisted(() => ({ getGasConfig: vi.fn() }));
vi.mock("@/lib/web3/gas-strategy", () => ({
  getGasStrategy: () => ({ getGasConfig }),
}));

import { readHoldings } from "@/lib/org/read-holdings";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test-holdings-";
const ORG = `${PREFIX}org`;
const USER = `${PREFIX}user`;
const WALLET = `0x${"a1".repeat(20)}`;
const OLD_WALLET = `0x${"b2".repeat(20)}`;
const SAFE = `0x${"c3".repeat(20)}`;
const SOLANA = "So11111111111111111111111111111111111111112";
const LISTED = `0x${"d4".repeat(20)}`;
const ADDED = `0x${"e5".repeat(20)}`;
const ARC_USDC = "0x3600000000000000000000000000000000000000";
// Numbers no real network has, so rows of a seeded database do not matter.
const MAIN = 990_001;
const OTHER = 990_002;
const TEST_NET = 990_003;
const SOL = 990_004;
const ARC = 5042;
const TEMPO = 4217;
const TEMPO_TEST = 42_431;
const BASE = 8453;
const FEE_ORACLE = "0x420000000000000000000000000000000000000F";

type Amounts = Record<string, bigint | Error>;

const OTHER_ORG = `${PREFIX}other`;
const THEIRS = `0x${"f6".repeat(20)}`;
const SWITCHED_OFF = 990_005;

describe("reading what is left in an organization", () => {
  let sql: ReturnType<typeof postgres>;
  /** Raw amounts by "chain:owner" or "chain:owner:token". */
  let amounts: Amounts;
  let calls: string[];
  /** What a connection says it serves: the right network by default. */
  let identity: { primary?: unknown; fallback?: unknown };
  let decimals: number;
  let mint: string | null;
  let feeData: () => Promise<object>;
  let chainsBefore: {
    chain_id: number;
    is_enabled: boolean;
    is_testnet: boolean | null;
  }[];

  const answer = (key: string): bigint => {
    calls.push(key);
    const value = amounts[key] ?? BigInt(0);
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };

  async function cleanup(): Promise<void> {
    await sql`DELETE FROM organization WHERE id IN (${ORG}, ${OTHER_ORG})`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
    await sql`DELETE FROM supported_tokens WHERE id LIKE ${`${PREFIX}%`}`;
    await sql`DELETE FROM chains WHERE id LIKE ${`${PREFIX}%`}`;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
    await cleanup();
    chainsBefore =
      await sql`SELECT chain_id, is_enabled, is_testnet FROM chains`;
    // Test networks are not read, so rows of a seeded database do not matter.
    await sql`UPDATE chains SET is_enabled = false, is_testnet = true`;
    for (const [id, name, type, testnet] of [
      [MAIN, "Main", "evm", false],
      [OTHER, "Other", "evm", null],
      [TEST_NET, "Test", "evm", true],
      [SOL, "Sol", "solana", false],
    ] as const) {
      await sql`INSERT INTO chains (id, chain_id, name, symbol, chain_type, default_primary_rpc, is_testnet, is_enabled) VALUES (${`${PREFIX}${id}`}, ${id}, ${name}, 'COIN', ${type}, 'http://x', ${testnet}, true)`;
    }
    for (const id of [ARC, TEMPO, TEMPO_TEST, BASE]) {
      await sql`INSERT INTO chains (id, chain_id, name, symbol, default_primary_rpc, is_testnet, is_enabled) VALUES (${`${PREFIX}${id}`}, ${id}, ${`n${id}`}, 'USDC', 'http://x', false, true) ON CONFLICT (chain_id) DO UPDATE SET is_enabled = true, is_testnet = false`;
    }
    await sql`INSERT INTO supported_tokens (id, chain_id, token_address, symbol, name, decimals, is_stablecoin) VALUES
      (${`${PREFIX}t1`}, ${MAIN}, ${LISTED}, 'USDC', 'USD Coin', 6, true)`;
    await sql`INSERT INTO supported_tokens (id, chain_id, token_address, symbol, name, decimals, is_stablecoin) VALUES
      (${`${PREFIX}t2`}, ${ARC}, ${ARC_USDC}, 'USDC', 'USD Coin', 6, true) ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO users (id, name, email, created_at, updated_at) VALUES (${USER}, 'Ada', 'ada@holdings.test', now(), now())`;
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG}, 'Acme', ${ORG}, now()), (${OTHER_ORG}, 'Other', ${OTHER_ORG}, now())`;
    await sql`INSERT INTO organization_wallets (id, organization_id, user_id, email, wallet_address, solana_address, is_active) VALUES
      (${`${PREFIX}w1`}, ${ORG}, ${USER}, 'a@b.c', ${WALLET}, ${SOLANA}, true),
      (${`${PREFIX}w2`}, ${ORG}, ${USER}, 'a@b.c', ${OLD_WALLET}, NULL, false)`;
    await sql`INSERT INTO safe_wallets (id, organization_id, chain_id, safe_address, owners, threshold, salt_nonce, singleton_address, factory_address) VALUES
      (${`${PREFIX}s`}, ${ORG}, ${MAIN}, ${SAFE}, '[]', 1, '0', 'a', 'b')`;
    await sql`INSERT INTO organization_tokens (id, organization_id, chain_id, token_address, symbol, name, decimals) VALUES (${`${PREFIX}o3`}, ${OTHER_ORG}, ${MAIN}, ${THEIRS}, 'X', 'X', 2)`;
    await sql`INSERT INTO organization_tokens (id, organization_id, chain_id, token_address, symbol, name, decimals) VALUES
      (${`${PREFIX}o1`}, ${ORG}, ${MAIN}, ${ADDED}, 'ODD', 'Odd', 2),
      (${`${PREFIX}o2`}, ${ORG}, ${MAIN}, ${LISTED.toUpperCase().replace("0X", "0x")}, 'USDC', 'Again', 6)`;
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    for (const row of chainsBefore) {
      await sql`UPDATE chains SET is_enabled = ${row.is_enabled}, is_testnet = ${row.is_testnet} WHERE chain_id = ${row.chain_id}`;
    }
    await sql.end();
  }, 60_000);

  beforeEach(() => {
    amounts = {};
    calls = [];
    identity = {};
    decimals = 3;
    mint = null;
    feeData = async () => ({ maxFeePerGas: BigInt(1e9) });
    getGasConfig.mockImplementation(async (_provider, gas: bigint) => ({
      gasLimit: gas * BigInt(2),
      maxFeePerGas: BigInt(3e9),
    }));
    const says = async (which: "primary" | "fallback", right: unknown) => {
      const given = which in identity ? identity[which] : right;
      if (given instanceof Error) {
        throw given;
      }
      return given;
    };
    evm.mockImplementation((_scope, chainId: number) => {
      const hex = `0x${chainId.toString(16)}`;
      const provider = {
        getBalance: async (owner: string) => answer(`${chainId}:${owner}`),
        call: async ({ to, data }: { to: string; data: string }) =>
          to === FEE_ORACLE
            ? `0x${(1e12).toString(16).padStart(64, "0")}`
            : `0x${answer(`${chainId}:0x${data.slice(-40)}:${to}`).toString(16)}`,
        getFeeData: () => feeData(),
        send: () => says("primary", hex),
      };
      return Promise.resolve({
        manager: {
          executeWithFailover: (run: (p: unknown) => Promise<unknown>) =>
            run(provider),
          getProvider: () => provider,
          getFallbackProvider: () => ({ send: () => says("fallback", hex) }),
        },
      });
    });
    solana.mockImplementation((_scope, chainId: number) =>
      Promise.resolve({
        manager: {
          getConnection: () => ({
            getGenesisHash: () => says("primary", "genesis"),
          }),
          getFallbackConnection: () => null,
          executeWithFailover: (run: (c: unknown) => Promise<unknown>) =>
            run({
              getBalance: async (owner: { toBase58(): string }) =>
                Number(answer(`${chainId}:${owner.toBase58()}`)),
              getParsedTokenAccountsByOwner: async (
                owner: { toBase58(): string },
                { programId }: { programId: { toBase58(): string } }
              ) => ({
                value: [
                  {
                    account: {
                      data: {
                        parsed: {
                          info: {
                            mint:
                              mint ??
                              `mint-${programId.toBase58().slice(0, 7)}`,
                            tokenAmount: {
                              amount: String(
                                answer(
                                  `${chainId}:${owner.toBase58()}:${programId.toBase58().slice(0, 7)}`
                                )
                              ),
                              decimals,
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              }),
            }),
        },
      })
    );
  });

  const found = async (options?: { testNetworks?: boolean }) => {
    const { networks, unreadable } = await readHoldings(ORG, options);
    return {
      unreadable: unreadable.map(({ name }) => name),
      holdings: networks.flatMap(({ chainId, holdings }) =>
        holdings.map(
          ({ place, raw, decimals, tokenAddress }) =>
            `${chainId} ${place.kind} ${raw}/${decimals} ${tokenAddress ?? "coin"}`
        )
      ),
      networks,
    };
  };

  it("finds coins and tokens in wallets, unused wallets and Safes", async () => {
    amounts = {
      [`${MAIN}:${WALLET}`]: BigInt(5),
      [`${OTHER}:${OLD_WALLET}`]: BigInt(6),
      [`${MAIN}:${SAFE}`]: BigInt(7),
      [`${MAIN}:${SAFE}:${LISTED}`]: BigInt(8),
      [`${MAIN}:${OLD_WALLET}:${ADDED}`]: BigInt(9),
      [`${SOL}:${SOLANA}`]: BigInt(10),
      [`${SOL}:${SOLANA}:Tokenke`]: BigInt(11),
      [`${SOL}:${SOLANA}:TokenzQ`]: BigInt(12),
    };
    const { holdings, unreadable } = await found();
    expect(unreadable).toEqual([]);
    expect(holdings.sort()).toEqual(
      [
        `${MAIN} wallet 5/18 coin`,
        `${OTHER} inactive-wallet 6/18 coin`,
        `${MAIN} safe 7/18 coin`,
        `${MAIN} safe 8/6 ${LISTED}`,
        `${MAIN} inactive-wallet 9/2 ${ADDED}`,
        `${SOL} wallet 10/9 coin`,
        `${SOL} wallet 11/3 mint-Tokenke`,
        `${SOL} wallet 12/3 mint-TokenzQ`,
      ].sort()
    );
    // A Safe lives on one network, and a token added twice is read once.
    expect(calls).not.toContain(`${OTHER}:${SAFE}`);
    expect(
      calls.filter((call) => call === `${MAIN}:${WALLET}:${LISTED}`)
    ).toHaveLength(1);
  });

  it("uses KeeperHub's own connections", async () => {
    await found();
    for (const [scope] of [...evm.mock.calls, ...solana.mock.calls]) {
      expect(scope).toMatchObject({
        kind: "platform",
        purpose: "organization-delete",
      });
    }
  });

  it("reads test networks only when asked", async () => {
    await found();
    expect(calls.some((call) => call.startsWith(`${TEST_NET}:`))).toBe(false);
    await found({ testNetworks: true });
    expect(calls).toContain(`${TEST_NET}:${WALLET}`);
  });

  it("counts Arc's coin once and asks Tempo for tokens only", async () => {
    await found();
    expect(calls).toContain(`${ARC}:${WALLET}`);
    expect(calls).not.toContain(`${ARC}:${WALLET}:${ARC_USDC}`);
    expect(calls).not.toContain(`${TEMPO}:${WALLET}`);
    expect(calls).not.toContain(`${TEMPO_TEST}:${WALLET}`);
  });

  it("names a network it could not read, and still reads the others", async () => {
    amounts = {
      [`${MAIN}:${SAFE}:${LISTED}`]: new Error("offline"),
      [`${OTHER}:${WALLET}`]: BigInt(1),
    };
    const { holdings, unreadable } = await found();
    expect(unreadable).toEqual(["Main"]);
    expect(holdings).toEqual([`${OTHER} wallet 1/18 coin`]);
  });

  it("passes over an added contract that is no token, but not one of ours", async () => {
    const refused = Object.assign(new Error("reverted"), {
      code: "CALL_EXCEPTION",
      data: "0x08c379a0",
    });
    amounts = { [`${MAIN}:${WALLET}:${ADDED}`]: refused };
    expect((await found()).unreadable).toEqual([]);
    amounts = { [`${MAIN}:${WALLET}:${LISTED}`]: refused };
    expect((await found()).unreadable).toEqual(["Main"]);
  });

  it("says what a withdrawal costs", async () => {
    amounts = { [`${MAIN}:${WALLET}`]: BigInt(1) };
    const { networks } = await found();
    const main = networks.find(({ chainId }) => chainId === MAIN);
    expect(main?.fees.coin).toBeCloseTo(0.000_021, 9);
    expect(main?.fees.token).toBeCloseTo(0.000_065, 9);
    // Twice the gas at three times the price, as the strategy says.
    expect(main?.reserve?.token).toBeCloseTo(0.000_54, 9);
    expect(main?.reserve?.safe).toBeCloseTo(0.0009, 9);
    expect(main?.reserve?.deploy).toBeCloseTo(0.0018, 9);
  });

  it("adds the Ethereum fee where a network has one", async () => {
    amounts = { [`${BASE}:${WALLET}`]: BigInt(1) };
    const { networks } = await found();
    const base = networks.find(({ chainId }) => chainId === BASE);
    // Twice the Ethereum fee and once the operator's: 3 times 0.000001.
    expect(base?.fees.coin).toBeCloseTo(0.000_024, 9);
    expect(base?.fees.token).toBeCloseTo(0.000_068, 9);
    expect(base?.reserve?.token).toBeCloseTo(0.000_543, 9);
  });

  it("still lists the money when the fees cannot be read", async () => {
    amounts = { [`${MAIN}:${WALLET}`]: BigInt(1) };
    feeData = () => Promise.reject(new Error("offline"));
    getGasConfig.mockRejectedValue(new Error("offline"));
    const { networks, holdings } = await found();
    expect(holdings).toHaveLength(1);
    expect(networks.find(({ chainId }) => chainId === MAIN)).toMatchObject({
      fees: { coin: 0, token: 0 },
      reserve: null,
    });
  });

  it("reads only this organization's tokens", async () => {
    await found();
    expect(calls).toContain(`${MAIN}:${WALLET}:${ADDED}`);
    expect(calls.some((call) => call.endsWith(THEIRS))).toBe(false);
  });

  it.each([
    ["evm", OTHER_ORG, false],
    ["evm", ORG, true],
    ["solana", ORG, true],
  ])("names a switched-off %s network of %s: %s", async (type, id, named) => {
    await sql`INSERT INTO chains (id, chain_id, name, symbol, chain_type, default_primary_rpc, is_testnet, is_enabled) VALUES (${`${PREFIX}off`}, ${SWITCHED_OFF}, 'Off', 'COIN', ${type}, 'http://x', false, false)`;
    try {
      const { networks, unreadable, switchedOff } = await readHoldings(id);
      expect(switchedOff).toEqual(named ? ["Off"] : []);
      expect(unreadable).toEqual([]);
      // The others are read all the same.
      expect(networks.length > 0).toBe(named);
      expect(calls.some((call) => call.startsWith(`${SWITCHED_OFF}:`))).toBe(
        false
      );
    } finally {
      await sql`DELETE FROM chains WHERE chain_id = ${SWITCHED_OFF}`;
    }
  });

  it.each<["Safe" | "token" | "payment"]>([["Safe"], ["token"], ["payment"]])(
    "reads a switched-off network where they have a %s",
    async (use) => {
      await sql`INSERT INTO chains (id, chain_id, name, symbol, default_primary_rpc, is_testnet, is_enabled) VALUES (${`${PREFIX}off`}, ${SWITCHED_OFF}, 'Off', 'COIN', 'http://x', false, false)`;
      if (use === "Safe") {
        await sql`INSERT INTO safe_wallets (id, organization_id, chain_id, safe_address, owners, threshold, salt_nonce, singleton_address, factory_address) VALUES
          (${`${PREFIX}soff`}, ${ORG}, ${SWITCHED_OFF}, ${SAFE}, '[]', 1, '0', 'a', 'b')`;
      }
      if (use === "token") {
        await sql`INSERT INTO organization_tokens (id, organization_id, chain_id, token_address, symbol, name, decimals) VALUES (${`${PREFIX}toff`}, ${ORG}, ${SWITCHED_OFF}, ${ADDED}, 'ODD', 'Odd', 2)`;
      }
      const read = () =>
        readHoldings(ORG, {
          paymentsOn: use === "payment" ? [SWITCHED_OFF] : [],
        });
      const place = use === "Safe" ? SAFE : WALLET;
      try {
        amounts = { [`${SWITCHED_OFF}:${place}`]: BigInt(5) };
        const { networks, unreadable, switchedOff } = await read();
        expect(
          networks.find(({ chainId }) => chainId === SWITCHED_OFF)
        ).toMatchObject({
          switchedOff: true,
          holdings: [{ raw: BigInt(5), place: { address: place } }],
        });
        expect([unreadable, switchedOff]).toEqual([[], []]);
        expect(evm).toHaveBeenCalledWith(
          expect.anything(),
          SWITCHED_OFF,
          expect.objectContaining({ includeSwitchedOff: true })
        );
        // A read that fails there blocks like on any other network.
        amounts = { [`${SWITCHED_OFF}:${place}`]: new Error("offline") };
        expect(await read()).toMatchObject({
          unreadable: [{ chainId: SWITCHED_OFF, name: "Off" }],
          switchedOff: [],
        });
      } finally {
        await sql`DELETE FROM safe_wallets WHERE id = ${`${PREFIX}soff`}`;
        await sql`DELETE FROM organization_tokens WHERE id = ${`${PREFIX}toff`}`;
        await sql`DELETE FROM chains WHERE chain_id = ${SWITCHED_OFF}`;
      }
    }
  );

  it.each<["evm" | "solana", string, object, boolean]>([
    ["evm", "serves it", {}, true],
    ["evm", "is dead, but the other is not", { primary: new Error("x") }, true],
    ["evm", "serves another", { primary: "0x1" }, false],
    ["evm", "has a second one that serves another", { fallback: "0x1" }, false],
    [
      "evm",
      "is dead, and the other as well",
      { primary: new Error("x"), fallback: new Error("x") },
      false,
    ],
    ["solana", "serves it", {}, true],
    ["solana", "serves another", { primary: "other" }, false],
  ])(
    "a used switched-off %s network whose connection %s",
    async (type, _, says, readable) => {
      await sql`INSERT INTO chains (id, chain_id, name, symbol, chain_type, default_primary_rpc, is_testnet, is_enabled) VALUES (${`${PREFIX}off`}, ${SWITCHED_OFF}, 'Off', 'COIN', ${type}, 'http://x', false, false)`;
      try {
        identity = says;
        amounts = {
          [`${SWITCHED_OFF}:${type === "evm" ? WALLET : SOLANA}`]: BigInt(5),
        };
        const { networks, unreadable } = await readHoldings(ORG, {
          paymentsOn: [SWITCHED_OFF],
        });
        expect(unreadable.map(({ name }) => name)).toEqual(
          readable ? [] : ["Off"]
        );
        expect(networks.filter(({ switchedOff }) => switchedOff)).toMatchObject(
          readable ? [{ holdings: [{ raw: BigInt(5) }] }] : []
        );
      } finally {
        await sql`DELETE FROM chains WHERE chain_id = ${SWITCHED_OFF}`;
      }
    }
  );

  it.each([
    ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USDC"],
    ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDT"],
    // The same letters in another case are another token.
    ["epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v", null],
  ])("knows the dollar coins of Solana: %s", async (mintAddress, symbol) => {
    mint = mintAddress;
    amounts = { [`${SOL}:${SOLANA}:Tokenke`]: BigInt(7) };
    const { networks } = await found();
    expect(networks.flatMap(({ holdings }) => holdings)).toEqual([
      expect.objectContaining({
        tokenAddress: mintAddress,
        symbol: symbol ?? mintAddress,
        onOurList: symbol !== null,
        isStablecoin: symbol !== null,
      }),
    ]);
  });

  it("takes any number of decimals, and adds up accounts of one token", async () => {
    decimals = 255;
    mint = "mint";
    amounts = {
      [`${SOL}:${SOLANA}:Tokenke`]: BigInt(7),
      [`${SOL}:${SOLANA}:TokenzQ`]: BigInt(5),
    };
    expect((await found()).holdings).toEqual([`${SOL} wallet 12/255 mint`]);
  });

  it("says which Safes must be deployed first", async () => {
    amounts = { [`${MAIN}:${SAFE}`]: BigInt(1) };
    for (const status of ["undeployed", "deployed"]) {
      await sql`UPDATE safe_wallets SET status = ${status} WHERE id = ${`${PREFIX}s`}`;
      const { networks } = await found();
      expect(
        networks.flatMap(({ holdings }) => holdings)[0].place.undeployed
      ).toBe(status === "undeployed");
    }
  });

  it("reads at most 100 added tokens and names the network", async () => {
    await sql`INSERT INTO organization_tokens (id, organization_id, chain_id, token_address, symbol, name, decimals)
      SELECT ${PREFIX} || 'many' || n, ${ORG}, ${OTHER}, '0x' || lpad(n::text, 40, '0'), 'M', 'M', 2 FROM generate_series(1, 101) n`;
    try {
      expect((await readHoldings(ORG)).tooManyTokens).toEqual(["Other"]);
      // They added them there, so it is read when it is switched off too.
      await sql`UPDATE chains SET is_enabled = false WHERE chain_id = ${OTHER}`;
      expect(await readHoldings(ORG)).toMatchObject({
        tooManyTokens: ["Other"],
        switchedOff: [],
      });
      const read = new Set(
        calls.filter((call) => call.startsWith(`${OTHER}:${WALLET}:0x`))
      );
      expect(read.size).toBe(100);
    } finally {
      await sql`UPDATE chains SET is_enabled = true WHERE chain_id = ${OTHER}`;
      await sql`DELETE FROM organization_tokens WHERE id LIKE ${`${PREFIX}many%`}`;
    }
  });

  // Through a real ethers provider: it words every refusal the same way.
  it.each<[string, object, boolean]>([
    ["reverts with data", { code: 3, message: "x", data: "0x01" }, true],
    ["reverts", { code: -32_000, message: "execution reverted" }, true],
    ["is asked too often", { code: -32_005, message: "rate limited" }, false],
    ["is behind", { code: -32_000, message: "header not found" }, false],
  ])("when the node %s", async (_, error, readable) => {
    const provider = new JsonRpcProvider("http://x", MAIN, {
      staticNetwork: true,
      batchMaxCount: 1,
    });
    provider._send = async (payload) => {
      const one = Array.isArray(payload) ? payload[0] : payload;
      const to = (one.params as { to?: string }[])[0]?.to;
      return [
        to === ADDED && one.method === "eth_call"
          ? { id: one.id, error }
          : { id: one.id, result: `0x${"0".repeat(64)}${"1".repeat(64)}` },
      ] as never;
    };
    vi.spyOn(provider, "getBalance").mockResolvedValue(BigInt(0));
    evm.mockResolvedValue({
      manager: {
        executeWithFailover: (run: (p: unknown) => Promise<unknown>) =>
          run(provider),
        getProvider: () => provider,
      },
    });
    const { unreadable, holdings } = await found();
    expect(unreadable.includes("Main")).toBe(!readable);
    // Only the first number of an answer that is too long.
    expect(holdings).toEqual([]);
    provider.destroy();
  });

  it("does not take an answer that is no number for zero", async () => {
    evm.mockResolvedValue({
      manager: {
        executeWithFailover: (run: (p: unknown) => Promise<unknown>) =>
          run({ getBalance: async () => BigInt(0), call: async () => "0xzz" }),
      },
    });
    expect((await found()).unreadable).toContain("Main");
  });

  it("does not take an unreadable Solana account for an empty one", async () => {
    solana.mockResolvedValue({
      manager: {
        executeWithFailover: (run: (c: unknown) => Promise<unknown>) =>
          run({
            getBalance: async () => 0,
            getParsedTokenAccountsByOwner: async () => ({
              value: [{ account: { data: "raw" } }],
            }),
          }),
      },
    });
    expect((await found()).unreadable).toEqual(["Sol"]);
  });
});
