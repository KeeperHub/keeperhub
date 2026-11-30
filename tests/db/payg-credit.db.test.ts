/**
 * Pay-as-you-go credit against a real Postgres: a charge owed back (refund_due, a free paused run's) pays the
 * same organization's next charge instead of a transfer, once, and caps, usage and the history count each
 * charge once. Needs Postgres (DATABASE_URL, migrated).
 */
import "dotenv/config";
import { and, eq, like } from "drizzle-orm";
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

vi.mock("server-only", () => ({}));
// tests/setup.ts stubs @/lib/db; these tests must read Postgres.
vi.unmock("@/lib/db");

// The transfer: every call is one on-chain USDC transfer.
const transfers = vi.hoisted(() => ({ settle: vi.fn() }));
vi.mock("@/lib/payments/x402/server", () => ({
  facilitatorClient: {
    settle: (...args: unknown[]) => transfers.settle(...args),
  },
}));
vi.mock("@x402/evm/exact/client", () => ({
  ExactEvmScheme: class {
    createPaymentPayload() {
      return Promise.resolve({ x402Version: 2, payload: {} });
    }
  },
}));
vi.mock("@/lib/agentic-wallet/sign-typed-data", () => ({
  signTypedDataWithTurnkey: async () => "0xsig",
}));

const state = vi.hoisted(() => ({
  dailyCapRaw: "1000000",
  balance: vi.fn(async () => true as boolean | undefined),
}));
vi.mock("@/lib/billing/payg/config-store", () => ({
  getPaygSettings: async () => ({
    chainId: 8453,
    dailyCapRaw: state.dailyCapRaw,
    periodCapRaw: "1000000",
    startedAt: new Date("2026-01-01T00:00:00Z"),
    customized: true,
  }),
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWallet: async () => ({
    turnkeySubOrgId: "sub_1",
    walletAddress: `0x${"0a".repeat(20)}`,
  }),
}));
vi.mock("@/lib/billing/payg/pricing", () => ({
  getPaygExecutionPriceRaw: () => BigInt(10_000),
}));
vi.mock("@/lib/billing/payg/treasury", () => ({
  getPaygTreasuryOrNull: () => `0x${"0b".repeat(20)}`,
}));
vi.mock("@/lib/billing/payg/balance", () => ({
  hasSufficientUsdc: (...args: unknown[]) => state.balance(...(args as [])),
}));
const logs = vi.hoisted(() => ({ systemError: vi.fn() }));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemError: (...args: unknown[]) => logs.systemError(...args),
}));

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = `pcr_${Date.now().toString(36)}_`;
const USER_ID = `${PREFIX}user`;
const ORG_A = `${PREFIX}orga`;
const ORG_B = `${PREFIX}orgb`;
const WORKFLOW_A = `${PREFIX}wfa`;
const PRICE = "10000";
const OLD_TX = `0x${"9a".repeat(32)}`;

type Db = typeof import("@/lib/db").db;
type Ext = typeof import("@/lib/db/schema-extensions");
type Schema = typeof import("@/lib/db/schema");
type Autopay = typeof import("@/lib/billing/payg/autopay");
type Payments = typeof import("@/lib/billing/payg/payments");
type Refund = typeof import("@/lib/billing/payg/refund");
let db: Db;
let ext: Ext;
let schema: Schema;
let autopay: Autopay;
let payments: Payments;
let refund: Refund;
let seq = 0;
let txSeq = 0;

function nextId(label: string): string {
  seq += 1;
  return `${PREFIX}${label}${seq}`;
}

async function cleanup(): Promise<void> {
  const client = postgres(DATABASE_URL, { max: 1 });
  try {
    await client`DELETE FROM payg_payments WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM workflow_executions WHERE workflow_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  } finally {
    await client.end();
  }
}

/** A run of org A's workflow, so a refund can read the run's organization. */
async function newRun(): Promise<string> {
  const id = nextId("run");
  await db.insert(schema.workflowExecutions).values({
    id,
    workflowId: WORKFLOW_A,
    userId: USER_ID,
    organizationId: ORG_A,
    status: "running",
  });
  return id;
}

/** A charge owed back to the org (a free paused run's), as the refund leaves it. */
async function owedCharge(
  organizationId: string,
  values: Partial<Ext["paygPayments"]["$inferInsert"]> = {}
): Promise<string> {
  const [row] = await db
    .insert(ext.paygPayments)
    .values({
      organizationId,
      executionId: nextId("owed"),
      amountRaw: PRICE,
      txHash: OLD_TX,
      chainId: 8453,
      payerAddress: `0x${"0a".repeat(20)}`,
      treasuryAddress: `0x${"0b".repeat(20)}`,
      status: "refund_due",
      ...values,
    })
    .returning({ id: ext.paygPayments.id });
  return row.id;
}

async function rowsOf(organizationId: string) {
  return await db
    .select()
    .from(ext.paygPayments)
    .where(eq(ext.paygPayments.organizationId, organizationId));
}

async function paymentOf(executionId: string) {
  const [row] = await db
    .select()
    .from(ext.paygPayments)
    .where(eq(ext.paygPayments.executionId, executionId));
  return row;
}

/** What a finalize does to a run KeeperHub's pause made free: its write and the refund in one transaction. */
async function freeRun(executionId: string): Promise<void> {
  await refund.writeRunEnd({
    executionId,
    free: true,
    write: (q) =>
      q
        .update(schema.workflowExecutions)
        .set({ status: "skipped", billable: false })
        .where(eq(schema.workflowExecutions.id, executionId))
        .returning({ id: schema.workflowExecutions.id }),
    wrote: (rows) => rows.length > 0,
  });
}

describe.skipIf(SKIP)("pay-as-you-go credit", () => {
  beforeAll(async () => {
    await cleanup();
    vi.resetModules();
    ({ db } = await import("@/lib/db"));
    ext = await import("@/lib/db/schema-extensions");
    schema = await import("@/lib/db/schema");
    autopay = await import("@/lib/billing/payg/autopay");
    payments = await import("@/lib/billing/payg/payments");
    refund = await import("@/lib/billing/payg/refund");
    await db.insert(schema.users).values({
      id: USER_ID,
      name: "credit owner",
      email: `${PREFIX}@credit.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    for (const id of [ORG_A, ORG_B]) {
      await db.insert(schema.organization).values({
        id,
        name: id,
        slug: id.replaceAll("_", "-"),
        createdAt: new Date(),
      });
    }
    await db.insert(schema.workflows).values({
      id: WORKFLOW_A,
      name: WORKFLOW_A,
      userId: USER_ID,
      organizationId: ORG_A,
      nodes: [],
      edges: [],
    });
  }, 60_000);

  beforeEach(async () => {
    const client = postgres(DATABASE_URL, { max: 1 });
    try {
      await client`DELETE FROM payg_payments WHERE organization_id LIKE ${`${PREFIX}%`}`;
    } finally {
      await client.end();
    }
    state.dailyCapRaw = "1000000";
    state.balance.mockReset();
    state.balance.mockResolvedValue(true);
    transfers.settle.mockReset();
    transfers.settle.mockImplementation(async () => {
      txSeq += 1;
      return {
        success: true,
        transaction: `0x${txSeq.toString(16).padStart(64, "0")}`,
      };
    });
  });

  afterAll(async () => {
    await cleanup();
  });

  it("an owed charge pays the next run: no transfer, no balance read, the owed row turns credited", async () => {
    const owed = await owedCharge(ORG_A);
    const run = nextId("exec");
    const result = await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: run,
    });
    expect(result).toEqual({
      ok: true,
      txHash: null,
      amountRaw: BigInt(PRICE),
    });
    expect(transfers.settle).not.toHaveBeenCalled();
    expect(state.balance).not.toHaveBeenCalled();
    expect(await paymentOf(run)).toMatchObject({
      status: "settled",
      txHash: null,
      creditedFromId: owed,
      amountRaw: PRICE,
    });
    const [used] = await db
      .select()
      .from(ext.paygPayments)
      .where(eq(ext.paygPayments.id, owed));
    expect(used).toMatchObject({ status: "credited", txHash: OLD_TX });
    // The run after it has no credit left: a transfer.
    const next = nextId("exec");
    const paid = await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: next,
    });
    expect(paid.ok && paid.txHash).toMatch(/^0x/);
    expect(transfers.settle).toHaveBeenCalledTimes(1);
  });

  it("concurrent runs: each owed charge pays exactly one of them, the rest transfer", async () => {
    const owed = [await owedCharge(ORG_A), await owedCharge(ORG_A)];
    const runs = Array.from({ length: 8 }, () => nextId("exec"));
    const results = await Promise.all(
      runs.map((executionId) =>
        autopay.autopayForExecution({ organizationId: ORG_A, executionId })
      )
    );
    expect(results.every((result) => result.ok)).toBe(true);
    const rows = await rowsOf(ORG_A);
    const credited = rows.filter((row) => row.creditedFromId !== null);
    expect(credited.map((row) => row.creditedFromId).sort()).toEqual(
      [...owed].sort()
    );
    expect(transfers.settle).toHaveBeenCalledTimes(runs.length - owed.length);
    expect(
      rows.filter((row) => owed.includes(row.id)).map((row) => row.status)
    ).toEqual(["credited", "credited"]);
    expect(rows.filter((row) => row.status === "settled")).toHaveLength(
      runs.length
    );
  });

  it("an owed charge another claimer holds is skipped, not waited for: this run transfers", async () => {
    const owed = await owedCharge(ORG_A);
    const holder = postgres(DATABASE_URL, { max: 1 });
    try {
      await holder.begin(async (sql) => {
        await sql`SELECT id FROM payg_payments WHERE id = ${owed} FOR UPDATE`;
        const run = nextId("exec");
        const result = await autopay.autopayForExecution({
          organizationId: ORG_A,
          executionId: run,
        });
        expect(result.ok && result.txHash).toMatch(/^0x/);
        expect((await paymentOf(run)).creditedFromId).toBeNull();
      });
    } finally {
      await holder.end();
    }
    expect(transfers.settle).toHaveBeenCalledTimes(1);
    const [still] = await db
      .select()
      .from(ext.paygPayments)
      .where(eq(ext.paygPayments.id, owed));
    expect(still.status).toBe("refund_due");
  });

  it("an owed charge another run took first leaves this run to the balance check: an empty wallet is refused, nothing kept", async () => {
    const owed = await owedCharge(ORG_A);
    state.balance.mockResolvedValue(false);
    const holder = postgres(DATABASE_URL, { max: 1 });
    const run = nextId("exec");
    try {
      await holder.begin(async (sql) => {
        await sql`SELECT id FROM payg_payments WHERE id = ${owed} FOR UPDATE`;
        const result = await autopay.autopayForExecution({
          organizationId: ORG_A,
          executionId: run,
        });
        expect(result).toEqual({ ok: false, reason: "insufficient_funds" });
      });
    } finally {
      await holder.end();
    }
    expect(state.balance).toHaveBeenCalledTimes(1);
    expect(transfers.settle).not.toHaveBeenCalled();
    expect(await paymentOf(run)).toBeUndefined();
    const [still] = await db
      .select()
      .from(ext.paygPayments)
      .where(eq(ext.paygPayments.id, owed));
    expect(still.status).toBe("refund_due");
  });

  it("a claim that is no longer pending is never paid by credit and the owed charge stays owed", async () => {
    const owed = await owedCharge(ORG_A);
    const run = nextId("exec");
    expect(
      await payments.payPaygClaimWithCredit({
        organizationId: ORG_A,
        executionId: run,
        chainId: 8453,
        amountRaw: BigInt(PRICE),
      })
    ).toEqual({ kind: "claim_gone" });
    const [still] = await db
      .select()
      .from(ext.paygPayments)
      .where(eq(ext.paygPayments.id, owed));
    expect(still.status).toBe("refund_due");
    expect(await paymentOf(run)).toBeUndefined();
  });

  it("never uses another organization's owed charge, one of another amount or chain, or one already credited", async () => {
    const otherOrg = await owedCharge(ORG_B);
    const otherAmount = await owedCharge(ORG_A, { amountRaw: "20000" });
    const otherChain = await owedCharge(ORG_A, { chainId: 1 });
    const used = await owedCharge(ORG_A, { status: "credited" });
    const run = nextId("exec");
    const result = await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: run,
    });
    expect(result.ok && result.txHash).toMatch(/^0x/);
    expect(transfers.settle).toHaveBeenCalledTimes(1);
    expect(state.balance).toHaveBeenCalledTimes(1);
    expect((await paymentOf(run)).creditedFromId).toBeNull();
    const statuses = await db
      .select({ id: ext.paygPayments.id, status: ext.paygPayments.status })
      .from(ext.paygPayments)
      .where(like(ext.paygPayments.organizationId, `${PREFIX}%`));
    const statusOf = (id: string) =>
      statuses.find((row) => row.id === id)?.status;
    expect(statusOf(otherOrg)).toBe("refund_due");
    expect(statusOf(otherAmount)).toBe("refund_due");
    expect(statusOf(otherChain)).toBe("refund_due");
    expect(statusOf(used)).toBe("credited");
  });

  it("the claim itself passes over older owed charges it may not use and takes the usable one", async () => {
    const hourAgo = (minutes: number) =>
      new Date(Date.now() - (120 - minutes) * 60 * 1000);
    const unusable = [
      await owedCharge(ORG_B, { createdAt: hourAgo(1) }),
      await owedCharge(ORG_A, { amountRaw: "20000", createdAt: hourAgo(2) }),
      await owedCharge(ORG_A, { chainId: 1, createdAt: hourAgo(3) }),
      await owedCharge(ORG_A, { status: "credited", createdAt: hourAgo(4) }),
    ];
    const usable = await owedCharge(ORG_A, { createdAt: hourAgo(5) });
    const run = nextId("exec");
    await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: run,
    });
    expect((await paymentOf(run)).creditedFromId).toBe(usable);
    expect(transfers.settle).not.toHaveBeenCalled();
    const after = await db
      .select({ id: ext.paygPayments.id, status: ext.paygPayments.status })
      .from(ext.paygPayments)
      .where(like(ext.paygPayments.organizationId, `${PREFIX}%`));
    expect(
      unusable.map((id) => after.find((row) => row.id === id)?.status)
    ).toEqual(["refund_due", "refund_due", "refund_due", "credited"]);
  });

  it("a run the caps refuse does not use the credit; it stays owed", async () => {
    await db.insert(ext.paygPayments).values({
      organizationId: ORG_A,
      executionId: nextId("paid"),
      amountRaw: PRICE,
      txHash: OLD_TX,
      chainId: 8453,
      payerAddress: `0x${"0a".repeat(20)}`,
      treasuryAddress: `0x${"0b".repeat(20)}`,
      status: "settled",
    });
    const owed = await owedCharge(ORG_A);
    state.dailyCapRaw = PRICE;
    const run = nextId("exec");
    const result = await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: run,
    });
    expect(result).toEqual({ ok: false, reason: "daily_cap" });
    expect(await paymentOf(run)).toBeUndefined();
    const [still] = await db
      .select()
      .from(ext.paygPayments)
      .where(eq(ext.paygPayments.id, owed));
    expect(still.status).toBe("refund_due");
    expect(transfers.settle).not.toHaveBeenCalled();
  });

  it("caps, usage and the history count a credited run once, as its own charge", async () => {
    const since = new Date(Date.now() - 60 * 60 * 1000);
    await owedCharge(ORG_A);
    expect(await payments.getPaygSpentRaw(ORG_A, since)).toBe(BigInt(0));
    const run = nextId("exec");
    await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: run,
    });
    expect(await payments.getPaygSpentRaw(ORG_A, since)).toBe(BigInt(PRICE));
    expect(
      await payments.getPaygSpentRaw(ORG_A, since, undefined, {
        includePending: true,
      })
    ).toBe(BigInt(PRICE));
    expect(await payments.getPaygUsage(ORG_A, since)).toEqual({
      executions: 1,
      spentRaw: BigInt(PRICE),
    });
    const page = await payments.listPaygPaymentsPage(ORG_A, {
      limit: 10,
      offset: 0,
    });
    expect(page.total).toBe(2);
    const credited = page.items.find((item) => item.executionId === run);
    expect(credited).toMatchObject({ status: "settled", txHash: null });
    expect(credited?.creditedFromId).not.toBeNull();
    // The owed charge's real transfer stays in the history, marked credited.
    expect(page.items.find((item) => item.executionId !== run)).toMatchObject({
      status: "credited",
      txHash: OLD_TX,
    });
  });

  it("refund, credit, refund again: each charge is owed once and used once", async () => {
    const first = await newRun();
    await db.insert(ext.paygPayments).values({
      organizationId: ORG_A,
      executionId: first,
      amountRaw: PRICE,
      txHash: OLD_TX,
      chainId: 8453,
      payerAddress: `0x${"0a".repeat(20)}`,
      treasuryAddress: `0x${"0b".repeat(20)}`,
      status: "settled",
    });
    await freeRun(first);
    await freeRun(first);
    expect((await paymentOf(first)).status).toBe("refund_due");

    const second = await newRun();
    await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: second,
    });
    expect((await paymentOf(first)).status).toBe("credited");
    expect(await paymentOf(second)).toMatchObject({
      status: "settled",
      creditedFromId: (await paymentOf(first)).id,
    });

    // The credited run is itself freed: its credit-paid charge is owed once more, never twice.
    await freeRun(second);
    await freeRun(second);
    expect((await paymentOf(second)).status).toBe("refund_due");
    expect((await paymentOf(first)).status).toBe("credited");
    const owedNow = (await rowsOf(ORG_A)).filter(
      (row) => row.status === "refund_due"
    );
    expect(owedNow.map((row) => row.executionId)).toEqual([second]);

    const third = await newRun();
    await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: third,
    });
    expect((await paymentOf(third)).creditedFromId).toBe(
      (await paymentOf(second)).id
    );
    expect(
      (await rowsOf(ORG_A)).filter((row) => row.status === "refund_due")
    ).toEqual([]);
    expect(transfers.settle).not.toHaveBeenCalled();
  });

  it("a repeated charge of a paid execution is paid, never charged again: by credit, owed back or credited onward", async () => {
    await owedCharge(ORG_A);
    const run = await newRun();
    await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: run,
    });
    const again = await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: run,
    });
    expect(again).toEqual({ ok: true, txHash: null, amountRaw: BigInt(PRICE) });
    await freeRun(run);
    expect(
      await autopay.autopayForExecution({
        organizationId: ORG_A,
        executionId: run,
      })
    ).toMatchObject({ ok: true });
    await db
      .update(ext.paygPayments)
      .set({ status: "credited" })
      .where(eq(ext.paygPayments.executionId, run));
    expect(
      await autopay.autopayForExecution({
        organizationId: ORG_A,
        executionId: run,
      })
    ).toMatchObject({ ok: true });
    expect(transfers.settle).not.toHaveBeenCalled();
  });

  it("the database refuses a second charge paid by the same owed charge", async () => {
    const owed = await owedCharge(ORG_A, { status: "credited" });
    const values = {
      organizationId: ORG_A,
      amountRaw: PRICE,
      chainId: 8453,
      payerAddress: `0x${"0a".repeat(20)}`,
      treasuryAddress: `0x${"0b".repeat(20)}`,
      status: "settled",
      creditedFromId: owed,
    };
    await db
      .insert(ext.paygPayments)
      .values({ ...values, executionId: nextId("exec") });
    await expect(
      db
        .insert(ext.paygPayments)
        .values({ ...values, executionId: nextId("exec") })
    ).rejects.toThrow();
  });

  it("a transfer's settle never overwrites a charge already paid by credit", async () => {
    const owed = await owedCharge(ORG_A);
    const run = nextId("exec");
    await autopay.autopayForExecution({
      organizationId: ORG_A,
      executionId: run,
    });
    await payments.markPaygPaymentSettled(ORG_A, run, `0x${"cd".repeat(32)}`);
    expect(await paymentOf(run)).toMatchObject({
      status: "settled",
      txHash: null,
      creditedFromId: owed,
    });
  });

  it("a refund keyed on the run's organization leaves another organization's row of that execution id alone", async () => {
    const run = await newRun();
    await db.insert(ext.paygPayments).values({
      organizationId: ORG_B,
      executionId: run,
      amountRaw: PRICE,
      txHash: OLD_TX,
      chainId: 8453,
      payerAddress: `0x${"0a".repeat(20)}`,
      treasuryAddress: `0x${"0b".repeat(20)}`,
      status: "settled",
    });
    await freeRun(run);
    const [row] = await db
      .select()
      .from(ext.paygPayments)
      .where(
        and(
          eq(ext.paygPayments.executionId, run),
          eq(ext.paygPayments.organizationId, ORG_B)
        )
      );
    expect(row.status).toBe("settled");
  });

  describe("the reconciler's repair sweep and the stranded credit report", () => {
    const DAY = 24 * 60 * 60 * 1000;

    /** A run of org A that ended free (KeeperHub's pause) with its charge still settled: a flip that failed. */
    async function freeRunWithSettledCharge(
      run: Partial<Schema["workflowExecutions"]["$inferInsert"]> = {},
      charge: Partial<Ext["paygPayments"]["$inferInsert"]> = {}
    ): Promise<string> {
      const id = await newRun();
      await db
        .update(schema.workflowExecutions)
        .set({
          status: "skipped",
          billable: false,
          errorCode: "bundle-paused",
          completedAt: new Date(),
          ...run,
        })
        .where(eq(schema.workflowExecutions.id, id));
      await db.insert(ext.paygPayments).values({
        organizationId: ORG_A,
        executionId: id,
        amountRaw: PRICE,
        txHash: OLD_TX,
        chainId: 8453,
        payerAddress: `0x${"0a".repeat(20)}`,
        treasuryAddress: `0x${"0b".repeat(20)}`,
        status: "settled",
        ...charge,
      });
      return id;
    }

    it("owes the settled charge of a free paused run once; repeat passes change nothing", async () => {
      const free = await freeRunWithSettledCharge();
      expect(await refund.sweepOwedChargesOfFreeRuns()).toBeGreaterThanOrEqual(
        1
      );
      expect((await paymentOf(free)).status).toBe("refund_due");
      await refund.sweepOwedChargesOfFreeRuns();
      expect((await paymentOf(free)).status).toBe("refund_due");
      // The repaired row is a credit like any other.
      const next = nextId("exec");
      await autopay.autopayForExecution({
        organizationId: ORG_A,
        executionId: next,
      });
      expect((await paymentOf(next)).creditedFromId).toBe(
        (await paymentOf(free)).id
      );
    });

    it("keys on the run's end: a 3.5-day-old charge of a run that just ended free is owed; a run that ended over 3 days ago, or a charge over 4 days old, is not", async () => {
      const longRun = await freeRunWithSettledCharge(
        {},
        { createdAt: new Date(Date.now() - 3.5 * DAY) }
      );
      const endedLongAgo = await freeRunWithSettledCharge({
        completedAt: new Date(Date.now() - 3 * DAY - 60 * 1000),
      });
      // Known gap: a run that started over 4 days before it ended is out of the charge window.
      const chargedLongAgo = await freeRunWithSettledCharge(
        {},
        { createdAt: new Date(Date.now() - 4 * DAY - 60 * 1000) }
      );
      await refund.sweepOwedChargesOfFreeRuns();
      expect((await paymentOf(longRun)).status).toBe("refund_due");
      expect((await paymentOf(endedLongAgo)).status).toBe("settled");
      expect((await paymentOf(chargedLongAgo)).status).toBe("settled");
    });

    it("leaves billable runs, other skip codes and other organizations' rows alone", async () => {
      const billable = await freeRunWithSettledCharge({ billable: true });
      const waiting = await freeRunWithSettledCharge({
        errorCode: "bundle-waiting",
      });
      const unread = await freeRunWithSettledCharge({
        errorCode: "bundle-switch-unread",
      });
      const otherOrg = await freeRunWithSettledCharge(
        {},
        { organizationId: ORG_B }
      );
      await refund.sweepOwedChargesOfFreeRuns();
      for (const run of [billable, waiting, unread, otherOrg]) {
        expect((await paymentOf(run)).status).toBe("settled");
      }
    });

    it("owes the charge of a run the skip_if_running switch let through, skipped or Wallet is busy, never without the mark", async () => {
      const skipped = await freeRunWithSettledCharge({
        errorCode: null,
        skipSwitchOff: true,
      });
      const busy = await freeRunWithSettledCharge({
        status: "error",
        errorCode: null,
        skipSwitchOff: true,
      });
      const unmarked = await freeRunWithSettledCharge({
        status: "error",
        errorCode: null,
      });
      const billed = await freeRunWithSettledCharge({
        errorCode: null,
        skipSwitchOff: true,
        billable: true,
      });
      await refund.sweepOwedChargesOfFreeRuns();
      expect((await paymentOf(skipped)).status).toBe("refund_due");
      expect((await paymentOf(busy)).status).toBe("refund_due");
      expect((await paymentOf(unmarked)).status).toBe("settled");
      expect((await paymentOf(billed)).status).toBe("settled");
    });

    it("skips a charge another pass holds instead of waiting for it", async () => {
      const free = await freeRunWithSettledCharge();
      const holder = postgres(DATABASE_URL, { max: 1 });
      try {
        await holder.begin(async (sql) => {
          await sql`SELECT id FROM payg_payments WHERE execution_id = ${free} FOR UPDATE`;
          await refund.sweepOwedChargesOfFreeRuns();
          expect((await paymentOf(free)).status).toBe("settled");
        });
      } finally {
        await holder.end();
      }
      await refund.sweepOwedChargesOfFreeRuns();
      expect((await paymentOf(free)).status).toBe("refund_due");
    });

    /** A charge owed since its run ended endedDaysAgo days ago. */
    async function owedSince(
      endedDaysAgo: number,
      chargedDaysAgo = endedDaysAgo
    ) {
      const run = await newRun();
      await db
        .update(schema.workflowExecutions)
        .set({ completedAt: new Date(Date.now() - endedDaysAgo * DAY) })
        .where(eq(schema.workflowExecutions.id, run));
      await db.insert(ext.paygPayments).values({
        organizationId: ORG_A,
        executionId: run,
        amountRaw: PRICE,
        txHash: OLD_TX,
        chainId: 8453,
        payerAddress: `0x${"0a".repeat(20)}`,
        treasuryAddress: `0x${"0b".repeat(20)}`,
        status: "refund_due",
        createdAt: new Date(Date.now() - chargedDaysAgo * DAY),
      });
      return run;
    }

    // The first pass of an hour.
    const onTheHour = () => {
      const at = new Date();
      at.setUTCMinutes(1, 0, 0);
      return at;
    };

    it("reports owed charges unused for 30 days as one aggregate, aged from the run's end", async () => {
      const before = await refund.alertStrandedCredits(onTheHour());
      await owedSince(31);
      // Charged 40 days ago but owed only since its run ended a day ago: not stranded.
      await owedSince(1, 40);
      await owedSince(28);
      await owedCharge(ORG_A, {
        status: "credited",
        createdAt: new Date(Date.now() - 40 * DAY),
      });
      // Charged a day before its run ended, so the run end and the charge time differ.
      const oldestRun = await owedSince(35, 36);
      const report = await refund.alertStrandedCredits(onTheHour());
      expect(report?.count).toBe((before?.count ?? 0) + 2);
      expect(BigInt(report?.totalRaw ?? "0")).toBe(
        BigInt(before?.totalRaw ?? "0") + BigInt(PRICE) * BigInt(2)
      );
      // The oldest is the minimum of the 35-day row's run end and any older row already in the database.
      const asTime = (owedSince: string | undefined): number =>
        owedSince
          ? new Date(`${owedSince.replace(" ", "T")}Z`).getTime()
          : Number.POSITIVE_INFINITY;
      const [oldestEnd] = await db
        .select({ completedAt: schema.workflowExecutions.completedAt })
        .from(schema.workflowExecutions)
        .where(eq(schema.workflowExecutions.id, oldestRun));
      const oldest = asTime(report?.oldestOwedSince);
      expect(oldest).toBe(
        Math.min(
          asTime(before?.oldestOwedSince),
          oldestEnd.completedAt?.getTime() ?? 0
        )
      );
      expect(oldest).toBeLessThanOrEqual(Date.now() - 35 * DAY);
    });

    it("reports only on passes that start at minutes 1 to 4 of an hour, and once when two passes overlap", async () => {
      await owedSince(31);
      const minute = (m: number): Date => {
        const d = onTheHour();
        d.setUTCMinutes(m);
        return d;
      };
      expect(await refund.alertStrandedCredits(minute(0))).toBeNull();
      expect(await refund.alertStrandedCredits(minute(5))).toBeNull();
      expect(await refund.alertStrandedCredits(minute(3))).not.toBeNull();
      // A :03 pass that started a minute late.
      expect(await refund.alertStrandedCredits(minute(4))).not.toBeNull();
      const holder = postgres(DATABASE_URL, { max: 1 });
      try {
        await holder.begin(async (sql) => {
          await sql`SELECT pg_advisory_xact_lock(1346459975, 1)`;
          expect(await refund.alertStrandedCredits(onTheHour())).toBeNull();
        });
      } finally {
        await holder.end();
      }
      expect(await refund.alertStrandedCredits(onTheHour())).not.toBeNull();
    });
  });

  it("recording a transfer says whether a pending charge was there to record it", async () => {
    const run = nextId("exec");
    expect(
      await payments.markPaygPaymentSettled(ORG_A, run, `0x${"ef".repeat(32)}`)
    ).toBe(false);
    await db.insert(ext.paygPayments).values({
      organizationId: ORG_A,
      executionId: run,
      amountRaw: PRICE,
      chainId: 8453,
      payerAddress: `0x${"0a".repeat(20)}`,
      treasuryAddress: `0x${"0b".repeat(20)}`,
      status: "pending",
    });
    expect(
      await payments.markPaygPaymentSettled(ORG_A, run, `0x${"ef".repeat(32)}`)
    ).toBe(true);
    expect(await paymentOf(run)).toMatchObject({
      status: "settled",
      txHash: `0x${"ef".repeat(32)}`,
    });
  });

  it("recording a transfer for another organization finds no charge and leaves the claim pending", async () => {
    const run = nextId("exec");
    await db.insert(ext.paygPayments).values({
      organizationId: ORG_A,
      executionId: run,
      amountRaw: PRICE,
      chainId: 8453,
      payerAddress: `0x${"0a".repeat(20)}`,
      treasuryAddress: `0x${"0b".repeat(20)}`,
      status: "pending",
    });
    expect(
      await payments.markPaygPaymentSettled(ORG_B, run, `0x${"ef".repeat(32)}`)
    ).toBe(false);
    expect(await paymentOf(run)).toMatchObject({
      status: "pending",
      txHash: null,
    });
  });

  it("a failed flip still ends the run and logs its execution and organization (the workflow's when the run has none)", async () => {
    const run = await newRun();
    await db
      .update(schema.workflowExecutions)
      .set({ organizationId: null })
      .where(eq(schema.workflowExecutions.id, run));
    await db.insert(ext.paygPayments).values({
      organizationId: ORG_A,
      executionId: run,
      amountRaw: PRICE,
      txHash: OLD_TX,
      chainId: 8453,
      payerAddress: `0x${"0a".repeat(20)}`,
      treasuryAddress: `0x${"0b".repeat(20)}`,
      status: "settled",
    });
    const client = postgres(DATABASE_URL, { max: 1 });
    const fn = `${PREFIX}fail_flip`;
    try {
      // Fail this run's flip only.
      await client.unsafe(
        `CREATE FUNCTION "${fn}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'flip refused'; END $$`
      );
      await client.unsafe(
        `CREATE TRIGGER "${fn}" BEFORE UPDATE ON payg_payments FOR EACH ROW WHEN (NEW.execution_id = '${run}') EXECUTE FUNCTION "${fn}"()`
      );
      logs.systemError.mockClear();
      await freeRun(run);
    } finally {
      await client.unsafe(`DROP TRIGGER IF EXISTS "${fn}" ON payg_payments`);
      await client.unsafe(`DROP FUNCTION IF EXISTS "${fn}"()`);
      await client.end();
    }
    const [ended] = await db
      .select({ status: schema.workflowExecutions.status })
      .from(schema.workflowExecutions)
      .where(eq(schema.workflowExecutions.id, run));
    expect(ended.status).toBe("skipped");
    expect((await paymentOf(run)).status).toBe("settled");
    expect(logs.systemError).toHaveBeenCalledWith(
      "billing",
      "[PAYG] A free run's charge (paused, or let through by the skip_if_running switch) could not be made owed; the reconciler's sweep usually retries it",
      expect.any(Error),
      { execution_id: run, organization_id: ORG_A }
    );
  });
});
