import "dotenv/config";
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
const { evm } = vi.hoisted(() => ({ evm: vi.fn() }));
vi.mock("@/lib/org/open-network", () => ({ openEvm: evm }));

import { readOpenPayments } from "@/lib/org/read-open-payments";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test-open-pay-";
const ORG = `${PREFIX}org`;
const USER = `${PREFIX}user`;
// Stored as typed; the transactions table keeps it in lower case.
const WALLET = `0x${"Ab".repeat(20)}`;
const CHAIN = 990_011;
const TEST_NET = 990_012;
const SWITCHED_OFF = 990_013;
const OTHER_ORG = `${PREFIX}other`;
const SECOND = `0x${"cd".repeat(20)}`;
const HOUR = 60 * 60 * 1000;

describe("payments on their way", () => {
  let sql: ReturnType<typeof postgres>;
  /** The first nonce the network has not used, by wallet. */
  let used: Record<string, number>;
  let receipts: string[];
  /** Whether the switched-off network can be opened. */
  let opens: boolean;
  /** Whether one of its connections gives no answer. */
  let silent: boolean;
  let knownTo: { primary: string[]; fallback: string[] };

  async function cleanup(): Promise<void> {
    await sql`DELETE FROM pending_transactions WHERE wallet_address IN (${WALLET.toLowerCase()}, ${SECOND})`;
    await sql`DELETE FROM direct_executions WHERE id LIKE ${`${PREFIX}%`}`;
    await sql`DELETE FROM workflow_executions WHERE id LIKE ${`${PREFIX}%`}`;
    await sql`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await sql`DELETE FROM organization WHERE id IN (${ORG}, ${OTHER_ORG})`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
    await sql`DELETE FROM chains WHERE id LIKE ${`${PREFIX}%`}`;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
    await cleanup();
    await sql`INSERT INTO chains (id, chain_id, name, symbol, default_primary_rpc, is_testnet, is_enabled) VALUES
      (${`${PREFIX}a`}, ${CHAIN}, 'Main', 'COIN', 'http://x', false, true),
      (${`${PREFIX}b`}, ${TEST_NET}, 'Test', 'COIN', 'http://x', true, true),
      (${`${PREFIX}c`}, ${SWITCHED_OFF}, 'Off', 'COIN', 'http://x', false, false)`;
    await sql`INSERT INTO users (id, name, email, created_at, updated_at) VALUES (${USER}, 'Ada', 'ada@open-pay.test', now(), now())`;
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG}, 'Acme', ${ORG}, now()), (${OTHER_ORG}, 'Other', ${OTHER_ORG}, now())`;
    await sql`INSERT INTO organization_wallets (id, organization_id, user_id, email, wallet_address, is_active) VALUES (${`${PREFIX}w`}, ${ORG}, ${USER}, 'a@b.c', ${WALLET}, false), (${`${PREFIX}w2`}, ${ORG}, ${USER}, 'a@b.c', ${SECOND}, true)`;
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await sql.end();
  }, 60_000);

  beforeEach(async () => {
    used = { [WALLET.toLowerCase()]: 5, [SECOND]: 1 };
    receipts = [];
    opens = true;
    silent = false;
    knownTo = { primary: [], fallback: [] };
    await sql`DELETE FROM pending_transactions WHERE wallet_address IN (${WALLET.toLowerCase()}, ${SECOND})`;
    await sql`DELETE FROM tempo_held_payments WHERE id LIKE ${`${PREFIX}%`}`;
    await sql`DELETE FROM direct_executions WHERE id LIKE ${`${PREFIX}%`}`;
    await sql`DELETE FROM workflow_executions WHERE id LIKE ${`${PREFIX}%`}`;
    await sql`DELETE FROM payg_payments WHERE id LIKE ${`${PREFIX}%`}`;
    const provider = (name: "primary" | "fallback") => ({
      getTransactionCount: async (address: string) => used[address],
      getTransactionReceipt: async (hash: string) =>
        receipts.includes(hash) ? { hash } : null,
      send: async (method: string, [hash]: string[]) => {
        if (method !== "eth_getTransactionByHash" || hash === "0xfail") {
          throw new Error("offline");
        }
        return knownTo[name].includes(hash) ? { hash } : null;
      },
    });
    const [primary, fallback] = [provider("primary"), provider("fallback")];
    evm.mockImplementation(async ({ switchedOff }) => {
      if (switchedOff && !opens) {
        throw new Error("cannot be opened");
      }
      return {
        silent: switchedOff && silent,
        manager: {
          executeWithFailover: (run: (p: unknown) => Promise<unknown>) =>
            run(primary),
          getProvider: () => primary,
          getFallbackProvider: () => fallback,
        },
      };
    });
  });

  const send = (
    hash: string,
    row: {
      nonce: number;
      status?: string;
      hoursAgo?: number;
      chainId?: number;
      bundle?: string;
      publicHash?: string;
      wallet?: string;
      unsent?: boolean;
    }
  ) =>
    sql`INSERT INTO pending_transactions (wallet_address, chain_id, nonce, tx_hash, execution_id, status, submitted_at, bundle_runs) VALUES
      (${row.wallet ?? WALLET.toLowerCase()}, ${row.chainId ?? CHAIN}, ${row.nonce}, ${hash}, 'e', ${row.status ?? "pending"}, ${row.unsent ? null : new Date(Date.now() - (row.hoursAgo ?? 1) * HOUR)}, ${sql.json(
        row.bundle || row.publicHash
          ? [
              {
                executionId: "e",
                hashes: row.bundle ? [row.bundle] : [],
                signedAt: 1,
                ...(row.publicHash ? { public: { hash: row.publicHash } } : {}),
              },
            ]
          : []
      )})`;

  const open = async (options?: { testNetworks?: boolean }) =>
    (await readOpenPayments(ORG, options)).open;

  it.each([
    ["the network used its number", { nonce: 4 }, [], false],
    ["it was sent in the last 24 hours", { nonce: 5 }, [], true],
    [
      "we stored it as dropped in the last 24 hours",
      { nonce: 5, status: "dropped" },
      [],
      true,
    ],
    ["it is older and nobody knows it", { nonce: 5, hoursAgo: 25 }, [], false],
    [
      "it is older and one connection knows it",
      { nonce: 5, hoursAgo: 25 },
      ["0xa"],
      true,
    ],
    [
      "it is older and dropped, but known",
      { nonce: 5, hoursAgo: 25, status: "dropped" },
      ["0xa"],
      true,
    ],
    [
      "another hash of its number is known",
      { nonce: 5, hoursAgo: 25, bundle: "0xb" },
      ["0xb"],
      true,
    ],
    [
      "its public hash is known",
      { nonce: 5, hoursAgo: 25, publicHash: "0xc" },
      ["0xc"],
      true,
    ],
    ["we do not know when it was sent", { nonce: 5, unsent: true }, [], true],
    ["we stored it as confirmed", { nonce: 5, status: "confirmed" }, [], false],
  ])("a transaction counts when %s", async (_, row, fallback, counts) => {
    knownTo.fallback = fallback;
    await send("0xa", row);
    expect(await open()).toEqual(
      counts
        ? [
            {
              kind: "transaction",
              chainId: CHAIN,
              hash: "0xa",
              nonce: 5,
              ...("unsent" in row ? {} : { sentAt: expect.any(Date) }),
            },
          ]
        : []
    );
  });

  it("names a network that cannot say", async () => {
    evm.mockRejectedValue(new Error("offline"));
    await send("0xa", { nonce: 5 });
    expect(await readOpenPayments(ORG)).toEqual({
      open: [],
      unreadable: [CHAIN],
      networks: [CHAIN],
    });
  });

  it("does not take silence of one connection for unknown", async () => {
    await send("0xfail", { nonce: 5, hoursAgo: 25 });
    expect((await readOpenPayments(ORG)).unreadable).toEqual([CHAIN]);
  });

  it("compares each wallet with its own number", async () => {
    await send("0xa", { nonce: 2 });
    await send("0xb", { nonce: 2, wallet: SECOND });
    expect(await open()).toMatchObject([{ hash: "0xb" }]);
  });

  const hold = (
    status: string,
    { seconds = 60, chainId = 4217, organizationId = ORG, hash = "0xheld" } = {}
  ) =>
    sql`INSERT INTO tempo_held_payments (id, organization_id, chain_id, from_address, to_address, token_address, amount_raw, serialized_tx, precomputed_hash, nonce_key, valid_before, status)
      VALUES (${`${PREFIX}h`}, ${organizationId}, ${chainId}, 'a', 'b', 'c', '1', '0x', ${hash}, '1', ${Math.floor(Date.now() / 1000) + seconds}, ${status})`;
  const pay = (status: string, { chainId = 8453, organizationId = ORG } = {}) =>
    sql`INSERT INTO payg_payments (id, organization_id, execution_id, amount_raw, chain_id, payer_address, treasury_address, status) VALUES (${`${PREFIX}p`}, ${organizationId}, 'run', '1', ${chainId}, 'a', 'b', ${status})`;

  it("passes over test networks unless asked", async () => {
    await send("0xa", { nonce: 5, chainId: TEST_NET });
    await hold("pending", { chainId: TEST_NET });
    await pay("pending", { chainId: TEST_NET });
    expect(await open()).toEqual([]);
    expect(await open({ testNetworks: true })).toHaveLength(3);
  });

  it("asks a switched-off network about its payments too", async () => {
    await send("0xa", { nonce: 5, chainId: SWITCHED_OFF });
    await send("0xb", { nonce: 6, chainId: SWITCHED_OFF, hoursAgo: 25 });
    const { open: found, unreadable, networks } = await readOpenPayments(ORG);
    // The old one is unknown to every connection, so it was dropped.
    expect(found).toMatchObject([
      { kind: "transaction", chainId: SWITCHED_OFF, hash: "0xa", nonce: 5 },
    ]);
    expect([unreadable, networks]).toEqual([[], [SWITCHED_OFF]]);
    expect(evm).toHaveBeenCalledWith({
      chainId: SWITCHED_OFF,
      switchedOff: true,
    });
  });

  it("cannot read a payment when a switched-off network cannot be opened", async () => {
    opens = false;
    const unread = {
      open: [],
      unreadable: [SWITCHED_OFF],
      networks: [SWITCHED_OFF],
    };
    await send("0xa", { nonce: 5, chainId: SWITCHED_OFF, hoursAgo: 25 });
    expect(await readOpenPayments(ORG)).toEqual(unread);
    await sql`DELETE FROM pending_transactions WHERE chain_id = ${SWITCHED_OFF}`;
    await hold("pending", { chainId: SWITCHED_OFF });
    expect(await readOpenPayments(ORG)).toEqual(unread);
  });

  it("takes no payment for dropped while a connection is silent", async () => {
    silent = true;
    const old = { chainId: SWITCHED_OFF, hoursAgo: 25 };
    await send("0xa", { nonce: 5, ...old });
    expect((await readOpenPayments(ORG)).unreadable).toEqual([SWITCHED_OFF]);
    // Known to the others, or its nonce is used: no doubt.
    knownTo.primary = ["0xa"];
    await send("0xb", { nonce: 4, ...old });
    const { open: found, unreadable } = await readOpenPayments(ORG);
    expect(found).toMatchObject([{ hash: "0xa" }]);
    expect(unreadable).toEqual([]);
  });

  it("passes over what was dropped long ago on a switched-off network", async () => {
    opens = false;
    const old = { status: "dropped", hoursAgo: 25 };
    await send("0xa", { nonce: 5, chainId: SWITCHED_OFF, ...old });
    expect(await readOpenPayments(ORG)).toEqual({
      open: [],
      unreadable: [],
      networks: [],
    });
    // A new one, and one on a network that is on, are asked about.
    await send("0xb", { nonce: 6, chainId: SWITCHED_OFF, status: "dropped" });
    await send("0xc", { nonce: 5, ...old });
    expect((await readOpenPayments(ORG)).networks.sort()).toEqual(
      [CHAIN, SWITCHED_OFF].sort()
    );
  });

  it("names the network of an unsettled run", async () => {
    await pay("pending", {});
    const { open: found, networks } = await readOpenPayments(ORG);
    expect(networks).toEqual([found[0].chainId]);
  });

  it("passes over payments of another organization", async () => {
    await hold("pending", { organizationId: OTHER_ORG });
    await pay("pending", { organizationId: OTHER_ORG });
    expect(await open()).toEqual([]);
  });

  it.each<[string, string, number, string | null, boolean]>([
    ["can still be sent", "pending", 60, null, true],
    ["is being sent", "broadcasting", 60, null, true],
    ["was sent, not confirmed", "broadcast", 60, null, true],
    ["was sent and is on the network", "broadcast", 60, "receipt", false],
    ["failed on the network", "failed", 60, "receipt", false],
    ["failed, but one connection knows it", "failed", 60, "known", true],
    ["failed and nobody knows it", "failed", 60, null, false],
    ["has expired", "pending", -60, null, false],
    ["is confirmed", "confirmed", 60, null, false],
    ["was canceled", "canceled", 60, null, false],
  ])("a held payment that %s", async (_, status, seconds, network, counts) => {
    receipts = network === "receipt" ? ["0xheld"] : [];
    knownTo.fallback = network === "known" ? ["0xheld"] : [];
    await hold(status, { seconds });
    expect(await open()).toEqual(
      counts ? [{ kind: "held", chainId: 4217, id: `${PREFIX}h` }] : []
    );
  });

  it("names the network when it cannot say about a held payment", async () => {
    await hold("failed", { hash: "0xfail" });
    expect((await readOpenPayments(ORG)).unreadable).toEqual([4217]);
  });

  it.each([
    ["pending", true],
    ["settled", false],
    ["refund_due", false],
  ])("a pay-as-you-go payment that is %s", async (status, counts) => {
    await pay(status);
    expect(await open()).toEqual(
      counts
        ? [
            {
              kind: "payg",
              chainId: 8453,
              executionId: "run",
              sentAt: expect.any(Date),
            },
          ]
        : []
    );
  });

  describe("a run whose transaction has no receipt yet", () => {
    const run = async (
      hashes: object[],
      more: { org?: string; status?: string; hoursAgo?: number } = {}
    ) => {
      const org = more.org ?? ORG;
      const at = new Date(Date.now() - (more.hoursAgo ?? 1) * HOUR);
      await sql`INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges) VALUES (${`${PREFIX}${org}`}, 'F', ${USER}, ${org}, '[]', '[]') ON CONFLICT DO NOTHING`;
      await sql`INSERT INTO workflow_executions (id, workflow_id, user_id, status, transaction_hashes, started_at) VALUES (${`${PREFIX}run`}, ${`${PREFIX}${org}`}, ${USER}, ${more.status ?? "unconfirmed"}, ${sql.json(hashes as never)}, ${at})`;
    };
    const entry = (hash: string, chainId?: number) => ({
      hash,
      nodeId: "n",
      nodeName: "n",
      ...(chainId ? { chainId } : {}),
    });
    const found = (hash: string | null, chainId: number | null) => ({
      kind: "run",
      chainId,
      hash,
      sentAt: expect.any(Date),
    });

    it("counts, with each of its transactions", async () => {
      await run([entry("0x1", CHAIN), entry("0x2")]);
      expect(await open()).toEqual([found("0x1", CHAIN), found("0x2", null)]);
      expect((await readOpenPayments(ORG)).networks).toEqual([CHAIN]);
    });

    it("counts without a hash", async () => {
      await run([]);
      expect(await open()).toEqual([found(null, null)]);
    });

    it.each<[string, object[], Parameters<typeof run>[1]]>([
      ["it is a day old", [entry("0x1", CHAIN)], { hoursAgo: 25 }],
      ["it is confirmed", [entry("0x1", CHAIN)], { status: "success" }],
      ["it is another organization's", [], { org: OTHER_ORG }],
      ["it is on a test network", [entry("0x1", TEST_NET)], {}],
    ])("does not count when %s", async (_, hashes, more) => {
      await run(hashes, more);
      expect(await open()).toEqual([]);
    });

    it("counts when it ran long and ended just now", async () => {
      await run([entry("0x1", CHAIN)], { hoursAgo: 30 });
      await sql`UPDATE workflow_executions SET completed_at = now() WHERE id = ${`${PREFIX}run`}`;
      expect(await open()).toEqual([found("0x1", CHAIN)]);
    });

    it("is named once when the transaction is known already", async () => {
      await send("0xa", { nonce: 5 });
      await run([entry("0xa", CHAIN)]);
      expect(await open()).toMatchObject([
        { kind: "transaction", hash: "0xa" },
      ]);
    });

    it.each([
      ["unconfirmed", 1, true],
      ["unconfirmed", 25, false],
      ["completed", 1, false],
    ])("an API call that is %s for %d hours", async (status, hours, counts) => {
      const at = new Date(Date.now() - hours * HOUR);
      await sql`INSERT INTO direct_executions (id, organization_id, api_key_id, type, status, transaction_hash, network, created_at) VALUES (${`${PREFIX}call`}, ${ORG}, 'k', 'transfer', ${status}, '0x3', ${String(CHAIN)}, ${at})`;
      expect(await open()).toEqual(counts ? [found("0x3", CHAIN)] : []);
    });
  });
});
