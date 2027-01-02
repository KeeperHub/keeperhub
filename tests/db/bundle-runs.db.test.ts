/**
 * The bundle run tables against a real Postgres: one row per step run, shared
 * rows, the hashes with the nonce record, landings, proof of another use, and
 * the purge. The chain is a stub; only the SQL and the rules are real.
 */
import "dotenv/config";
import { asc, eq, like, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts stubs @/lib/db; this test must read Postgres.
vi.unmock("@/lib/db");

const h = vi.hoisted(() => ({
  provider: {} as Record<string, unknown>,
  logSystemError: vi.fn(),
  logWarn: vi.fn(),
  ethPrice: vi.fn(),
  evm: vi.fn(),
  claims: [] as Promise<unknown>[],
}));
// The real claim, kept so a test can wait for it: the send never does.
vi.mock("@/lib/web3/bundles/run-record", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/web3/bundles/run-record")>();
  return {
    ...actual,
    claimRun: (...args: Parameters<typeof actual.claimRun>) => {
      const claim = actual.claimRun(...args);
      h.claims.push(claim);
      return claim;
    },
  };
});
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemError: h.logSystemError,
  logWarn: h.logWarn,
}));
vi.mock("@/lib/billing/gas-credits", () => ({
  getFreshGasTokenPriceUsd: h.ethPrice,
}));
vi.mock("@/lib/rpc/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/engine")>()),
  rpc: { evm: h.evm },
}));

import { db } from "@/lib/db";
import {
  organization,
  pendingTransactions,
  users,
  workflows,
} from "@/lib/db/schema";
import {
  type BundleStepRun,
  bundleStepRuns,
  bundleSteps,
  type NewBundleStepRun,
  orgValueReservations,
} from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";
import { purgeBundleRuns } from "@/lib/retention/purge-bundle-runs";
import { type BundleOffer, claimRun } from "@/lib/web3/bundles/run-record";
import {
  type BundleRunRecorder,
  type BundleStepResult,
  bundleRunRecorder,
} from "@/lib/web3/bundles/run-recorder";
import { settleNonce, sweepBundleRuns } from "@/lib/web3/bundles/run-settle";
import { NonceManager } from "@/lib/web3/nonce-manager";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";

const PREFIX = `brn_${Date.now().toString(36)}_`;
const ORG = `${PREFIX}org`;
const WORKFLOW = `${PREFIX}wf`;
const WALLET = `0x${"ab".repeat(20)}`;
const OTHER = `0x${"cd".repeat(20)}`;
const NODE = "node-1";
const GWEI = BigInt(1_000_000_000);
const DAY_MS = 86_400_000;
const hash = (digit: string): string => `0x${digit.repeat(64)}`;
const inAMinute = (): number => Date.now() + 60_000;

// Block n is mined at this time, 12 s apart.
const GENESIS = 1_700_000_000;
const blockTime = (block: number): number => GENESIS + block * 12;

type Mined = {
  block: number;
  status?: number;
  from?: string;
  nonce?: number;
};

/** A chain with these transactions mined, its head at `head`. */
function chain(mined: Record<string, Mined>, head = 200): void {
  const at = (block: number) =>
    Object.entries(mined).filter(([, each]) => each.block === block);
  h.provider = {
    getBlockNumber: async () => head,
    getTransactionCount: async (_address: string, block: number) => {
      if (block > head) {
        throw new Error("unknown block");
      }
      return (
        7 + Object.values(mined).filter((each) => each.block <= block).length
      );
    },
    getTransactionReceipt: async (each: string) =>
      mined[each]
        ? {
            blockNumber: mined[each].block,
            status: mined[each].status ?? 1,
            gasUsed: BigInt(100_000),
            gasPrice: BigInt(12) * GWEI,
          }
        : null,
    getTransaction: async (each: string) =>
      mined[each]
        ? {
            blockNumber: mined[each].block,
            from: mined[each].from ?? WALLET,
            nonce: mined[each].nonce ?? 7,
          }
        : null,
    getBlock: async (block: number) => ({
      number: block,
      timestamp: blockTime(block),
      baseFeePerGas: BigInt(10) * GWEI,
      transactions: at(block).map(([each]) => each),
      prefetchedTransactions: at(block).map(([each, tx]) => ({
        hash: each,
        from: tx.from ?? WALLET,
        nonce: tx.nonce ?? 7,
      })),
    }),
  };
}

/** A node at block 400 without receipts for our hashes, and with the state of its last 128 blocks. */
function noOldState(): void {
  h.provider.getBlockNumber = async () => 400;
  h.provider.getTransactionReceipt = async () => null;
  h.provider.getTransactionCount = async (_: string, block: number) => {
    if (block < 272) {
      throw new Error("missing trie node");
    }
    return 8;
  };
}

const offer = (over: Partial<BundleOffer> = {}): BundleOffer => ({
  chainId: 1,
  walletAddress: WALLET,
  nonce: 7,
  lastTargetBlock: 102,
  tipWei: BigInt(2) * GWEI,
  maxFeeWei: BigInt(30) * GWEI,
  projectedBaseFeeWei: BigInt(11) * GWEI,
  gasEstimate: BigInt(90_000),
  gasLimit: BigInt(120_000),
  ...over,
});

const signedBlocks = (...digits: string[]) =>
  digits.map((digit, index) => ({
    number: 101 + index,
    tipWei: (BigInt(2 + index) * GWEI).toString(),
    hash: hash(digit),
  }));

function recorderOf(
  executionId: string,
  over: Record<string, unknown> = {},
  sendMode = "bundle"
): BundleRunRecorder {
  const recorder = bundleRunRecorder(
    { sendMode },
    {
      organizationId: ORG,
      workflowId: WORKFLOW,
      executionId,
      nodeId: NODE,
      nodeName: "Keeper call",
      ...over,
    }
  );
  if (!recorder) {
    throw new Error("not recorded");
  }
  return recorder;
}

async function claim(
  recorder: BundleRunRecorder,
  next: BundleOffer = offer()
): Promise<void> {
  recorder.claim(next);
  await Promise.allSettled(h.claims);
  // The recorder's own handlers run after the promise it was given.
  await new Promise((resolve) => setImmediate(resolve));
}

/** The nonce record with what these runs signed at nonce 7. */
const nonceRecord = (
  entries: {
    executionId: string;
    hashes: string[];
    public?: string;
    accepted?: boolean;
    node?: string;
  }[],
  over: Partial<typeof pendingTransactions.$inferInsert> = {}
) =>
  db.insert(pendingTransactions).values({
    walletAddress: WALLET,
    chainId: 1,
    nonce: 7,
    txHash: hash(entries[0]?.hashes[0] ?? "e"),
    executionId: entries[0]?.executionId ?? "elsewhere",
    workflowId: WORKFLOW,
    status: "pending",
    submittedAt: new Date(),
    bundleRuns: entries.map((entry) => ({
      executionId: entry.executionId,
      hashes: entry.hashes.map(hash),
      signedAt: Date.now(),
      node: { id: entry.node ?? NODE, name: NODE },
      ...(entry.public && {
        public: {
          hash: hash(entry.public),
          kind: "with-bundle" as const,
          at: Date.now(),
          ...(entry.accepted !== undefined && { accepted: entry.accepted }),
        },
      }),
    })),
    ...over,
  });

// The write inside the nonce record fails, as on a lock that is taken.
const BROKEN_TX = {
  transaction: () => Promise.reject(new Error("lock timeout")),
} as unknown as Tx;

/** A step that signed and was then cut off, or ended with `result`. */
async function send(
  executionId: string,
  options: {
    hashes?: string[];
    offer?: Partial<BundleOffer>;
    result?: BundleStepResult;
    context?: Record<string, unknown>;
  } = {}
): Promise<BundleRunRecorder> {
  const recorder = recorderOf(executionId, options.context);
  await claim(recorder, offer(options.offer));
  // That write gives up after 150 ms, which a busy machine can need: then again.
  for (let tries = 0; tries < 5; tries += 1) {
    const logged = h.logSystemError.mock.calls.length;
    await db.transaction((tx) =>
      recorder.signed(tx, signedBlocks(...(options.hashes ?? ["a", "b"])))
    );
    if (h.logSystemError.mock.calls.length === logged) {
      break;
    }
  }
  if (options.result) {
    await recorder.finish(options.result);
  }
  return recorder;
}

const MISS: BundleStepResult = {
  success: true,
  route: "bundle",
  included: false,
  notIncludedReason: "not-picked",
  builders: [{ name: "titan", accepted: true }],
};
const WIN: BundleStepResult = {
  success: true,
  route: "bundle",
  included: true,
  transactionHash: hash("b"),
  builders: [{ name: "titan", accepted: true }],
};
const WAITING: BundleStepResult = {
  success: true,
  route: "waiting",
  included: false,
};

const runs = (): Promise<BundleStepRun[]> =>
  db
    .select()
    .from(bundleStepRuns)
    .where(eq(bundleStepRuns.workflowId, WORKFLOW))
    .orderBy(asc(bundleStepRuns.firstAt));

const steps = () =>
  db.select().from(bundleSteps).where(eq(bundleSteps.organizationId, ORG));

async function onlyRun(): Promise<BundleStepRun> {
  const rows = await runs();
  expect(rows).toHaveLength(1);
  return rows[0];
}

/** Makes every row this much older, as if the time had passed. */
async function age(ms: number): Promise<void> {
  await db.execute(
    sql`UPDATE bundle_step_runs SET first_at = first_at - ${`${ms} ms`}::interval, last_at = last_at - ${`${ms} ms`}::interval WHERE workflow_id = ${WORKFLOW}`
  );
}

/** Runs `first` in a transaction left open while `second` waits for its row, then commits it. */
async function overlap(
  first: (tx: Tx) => Promise<unknown>,
  second: () => Promise<unknown>
): Promise<void> {
  let waiting: Promise<unknown> | undefined;
  await db.transaction(async (tx) => {
    await first(tx);
    waiting = second();
    for (let tries = 0; tries < 100; tries += 1) {
      const [{ n }] = await db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      );
      if (n > 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("the second never waited");
  });
  await waiting;
}

async function wipe(): Promise<void> {
  // Also what an earlier run of this file left when it was stopped: refs, wallet and nonces are the same in every run.
  await db
    .delete(bundleStepRuns)
    .where(like(bundleStepRuns.organizationId, "brn\\_%"));
  await db
    .delete(bundleSteps)
    .where(like(bundleSteps.organizationId, "brn\\_%"));
  await db
    .delete(pendingTransactions)
    .where(eq(pendingTransactions.walletAddress, WALLET));
}

describe.skipIf(SKIP)("bundle runs", () => {
  beforeAll(async () => {
    await db.insert(users).values({
      id: `${PREFIX}user`,
      name: "runs",
      email: `${PREFIX}@runs.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(organization).values({
      id: ORG,
      name: "Runs",
      slug: ORG.replaceAll("_", "-"),
      createdAt: new Date(),
    });
    await db.insert(workflows).values({
      id: WORKFLOW,
      name: WORKFLOW,
      userId: `${PREFIX}user`,
      organizationId: ORG,
      nodes: [{ id: NODE }],
      edges: [],
    });
  }, 60_000);

  afterAll(async () => {
    await wipe();
    await db.delete(workflows).where(eq(workflows.id, WORKFLOW));
    await db.delete(organization).where(eq(organization.id, ORG));
    await db.delete(users).where(eq(users.id, `${PREFIX}user`));
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", `orgs:${ORG}`);
    h.logSystemError.mockClear();
    h.logWarn.mockClear();
    h.claims = [];
    h.ethPrice.mockReset().mockResolvedValue(3000.5);
    h.evm.mockReset().mockImplementation(async () => ({
      manager: {
        executeWithFailover: (read: (provider: unknown) => unknown) =>
          read(h.provider),
      },
    }));
    chain({});
    await wipe();
  });

  describe("a run that sends", () => {
    it("has its reserve before the hashes, and both before it ends", async () => {
      const recorder = recorderOf("run-1");
      await claim(recorder);
      expect(await onlyRun()).toMatchObject({
        ref: "run-1::node-1",
        hashes: [],
        reserveOpen: true,
        feeMode: "manual",
        sendMode: "bundle",
        stepName: "Keeper call",
        highestCostWei: (BigInt(120_000) * BigInt(30) * GWEI).toString(),
        result: null,
      });
      await db.transaction((tx) => recorder.signed(tx, signedBlocks("a", "b")));
      expect(await onlyRun()).toMatchObject({
        hashes: [hash("a"), hash("b")],
        reserveOpen: true,
        result: null,
      });
      expect(h.logSystemError).not.toHaveBeenCalled();
    });

    it("is won with the real cost, on the day of its block", async () => {
      chain({ [hash("b")]: { block: 102 } });
      await send("run-1", { result: WIN });
      const run = await onlyRun();
      expect(run).toMatchObject({
        result: "won",
        reason: null,
        // Until the sweep finds the block a few blocks deep.
        reserveOpen: true,
        settledAt: null,
        landedHash: hash("b"),
        landedBlock: 102,
        landedOk: true,
        landedLate: false,
        tipWei: (BigInt(3) * GWEI).toString(),
        paidWei: (BigInt(100_000) * BigInt(12) * GWEI).toString(),
        baseFeeWei: (BigInt(10) * GWEI).toString(),
        gasUsed: "100000",
        ethPriceUsd: "3000.5",
        builders: [{ name: "titan", accepted: true }],
      });
      expect(run.paidAt?.toISOString()).toBe(
        new Date(blockTime(102) * 1000).toISOString()
      );
    });

    it("keeps its reserve after a miss, and when the platform cannot see the landing", async () => {
      await send("run-1", { result: MISS });
      await send("run-2", { result: WIN, offer: { nonce: 8 } });
      const rows = await runs();
      expect(rows[0]).toMatchObject({
        result: "not-counted",
        reason: "cannot-tell",
        sendOutcome: "not-picked",
        reserveOpen: true,
        paidWei: null,
      });
      expect(rows[1]).toMatchObject({
        result: "won",
        reserveOpen: true,
        paidWei: null,
      });

      // The sweep adds the cost of the win it knows about: not a late landing.
      await age(3_600_000);
      chain({
        [hash("e")]: { block: 90 },
        [hash("b")]: { block: 102, nonce: 8 },
      });
      await settleNonce(offer({ nonce: 8 }), { deadline: inAMinute() });
      expect((await runs())[1]).toMatchObject({
        result: "won",
        landedLate: false,
        reserveOpen: false,
        ethPriceUsd: "3000.5",
      });
    });

    it.each<[string, BundleStepResult, string, string]>([
      [
        "no builder took it",
        { ...MISS, builders: [{ name: "titan", accepted: false }] },
        "not-counted",
        "builder-without-offer",
      ],
      [
        "its public copy is open",
        {
          ...MISS,
          pending: true,
          publicCopy: { hash: hash("a"), accepted: null },
        },
        "not-counted",
        "public-pending",
      ],
      [
        "its public copy was mined",
        { ...WIN, publicCopy: { hash: hash("b"), accepted: true } },
        "not-counted",
        "public-won",
      ],
      [
        "its public copy reverted",
        {
          ...WIN,
          success: false,
          publicCopy: { hash: hash("b"), accepted: true },
        },
        "not-counted",
        "public-lost",
      ],
      [
        "a builder mined it reverted",
        { ...WIN, success: false },
        "not-counted",
        "reverted",
      ],
      [
        "its public copy was refused",
        { ...WIN, publicCopy: { hash: hash("b"), accepted: false } },
        "won",
        "",
      ],
    ])("reads the result: %s", async (_name, result, expected, reason) => {
      await send("run-1", { result });
      expect(await onlyRun()).toMatchObject({
        result: expected,
        reason: reason || null,
      });
    });

    it("counts each For Each item and loop pass as a run of its own", async () => {
      await send("run-1", { context: { iterationIndex: 0 } });
      await send("run-1", { context: { iterationIndex: 1 } });
      await send("run-1", { context: { iterationIndex: 1, loopPass: 2 } });
      expect((await runs()).map((run) => run.ref)).toEqual([
        "run-1:0:node-1",
        "run-1:1:node-1",
        "run-1:1@2:node-1",
      ]);
    });

    it("keeps one row when the step is repeated, before and after signing", async () => {
      await claim(recorderOf("run-1"), offer());
      await claim(recorderOf("run-1"), offer({ nonce: 8 }));
      expect(await onlyRun()).toMatchObject({ nonce: 8, hashes: [] });
      const signed = await send("run-1", { offer: { nonce: 8 } });
      await claim(recorderOf("run-1"), offer({ nonce: 8 }));
      expect(await onlyRun()).toMatchObject({
        nonce: 8,
        hashes: [hash("a"), hash("b")],
      });
      await signed.finish(MISS);
      // The repeat returns the first attempt's bundle: it decides nothing again.
      const repeat = recorderOf("run-1");
      repeat.replayed();
      await repeat.finish({ ...WIN });
      expect(await onlyRun()).toMatchObject({
        result: "not-counted",
        reason: "cannot-tell",
      });
    });

    it("gives the reserve back when nothing was sent after all", async () => {
      const recorder = recorderOf("run-1");
      await claim(recorder);
      await recorder.finish({ success: false });
      expect(await onlyRun()).toMatchObject({
        ref: null,
        result: "not-sent",
        reason: "refused",
        reserveOpen: false,
        nonce: null,
        highestCostWei: null,
        runs: 1,
      });
    });
  });

  describe("a failing record", () => {
    it("never rejects, and a later call adds the row the claim could not", async () => {
      const spy = vi
        .spyOn(db, "transaction")
        .mockRejectedValueOnce(new Error("db down"));
      const recorder = recorderOf("run-1");
      await claim(recorder);
      spy.mockRestore();
      expect(h.logSystemError).toHaveBeenCalledTimes(1);
      await db.transaction((tx) => recorder.signed(tx, signedBlocks("a")));
      expect(await onlyRun()).toMatchObject({
        hashes: [hash("a")],
        reserveOpen: true,
      });
    });

    it("leaves the nonce record's transaction whole", async () => {
      const recorder = recorderOf("run-1");
      await claim(recorder);
      await db.transaction(async (tx: Tx) => {
        await tx.insert(pendingTransactions).values({
          walletAddress: WALLET,
          chainId: 1,
          nonce: 7,
          txHash: hash("a"),
          executionId: "run-1",
          workflowId: WORKFLOW,
          status: "pending",
        });
        // A statement Postgres refuses, which would abort the whole transaction.
        await recorder.signed(tx, [
          { number: 101, tipWei: "1", hash: String.fromCharCode(0) },
        ]);
      });
      expect(h.logSystemError).toHaveBeenCalledTimes(1);
      expect(
        await db
          .select()
          .from(pendingTransactions)
          .where(eq(pendingTransactions.walletAddress, WALLET))
      ).toHaveLength(1);
      expect(await onlyRun()).toMatchObject({ hashes: [], reserveOpen: true });
    });

    it("adds the hashes at the end when they could not be written with the record", async () => {
      const recorder = recorderOf("run-1");
      await claim(recorder);
      const broken = {
        transaction: () => Promise.reject(new Error("lock timeout")),
      } as unknown as Tx;
      await recorder.signed(broken, signedBlocks("a"));
      await recorder.finish(MISS);
      expect(await onlyRun()).toMatchObject({
        hashes: [hash("a")],
        result: "not-counted",
        reserveOpen: true,
      });
    });

    it("logs a claim the database never answers, and its step goes on", async () => {
      vi.useFakeTimers();
      const spy = vi
        .spyOn(db, "transaction")
        .mockImplementation(() => new Promise(() => undefined));
      try {
        recorderOf("run-1").claim(offer());
        await vi.advanceTimersByTimeAsync(2000);
        expect(h.logSystemError).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("is undone with the nonce record when that fails", async () => {
      const recorder = recorderOf("run-1");
      await claim(recorder);
      await expect(
        db.transaction(async (tx) => {
          await recorder.signed(tx, signedBlocks("a"));
          throw new Error("record failed");
        })
      ).rejects.toThrow("record failed");
      expect(await onlyRun()).toMatchObject({ hashes: [] });
    });
  });

  it("writes the hashes with the nonce record", async () => {
    const manager = new NonceManager();
    const recorder = recorderOf("run-1");
    await claim(recorder);
    const session = {
      walletAddress: WALLET,
      chainId: 1,
      executionId: "run-1",
      currentNonce: 7,
      startedAt: new Date(),
      lockToken: "token",
    } as never;
    const record = (fail: boolean) =>
      manager.recordBundle(session, 7, {
        hashes: [hash("a")],
        lastTargetBlock: 102,
        workflowId: WORKFLOW,
        node: { id: NODE, name: NODE },
        inTransaction: async (tx) => {
          await recorder.signed(tx, signedBlocks("a"));
          if (fail) {
            throw new Error("undone");
          }
        },
      });
    const recorded = () =>
      db
        .select()
        .from(pendingTransactions)
        .where(eq(pendingTransactions.walletAddress, WALLET));
    await expect(record(true)).rejects.toThrow("undone");
    expect(await onlyRun()).toMatchObject({ hashes: [] });
    expect(await recorded()).toEqual([]);
    await record(false);
    expect(await onlyRun()).toMatchObject({ hashes: [hash("a")] });
    expect(await recorded()).toHaveLength(1);
  });

  // The value cap's reservation, the nonce record and the run's hashes are written together or not at all.
  describe("with an ETH value under the organization's cap", () => {
    const reservation = (over: object = {}) =>
      db
        .insert(orgValueReservations)
        .values({ organizationId: ORG, valueWei: "5", ...over })
        .returning({ id: orgValueReservations.id });
    const record = async (
      valueReservationId: string | undefined,
      recorder: BundleRunRecorder | undefined
    ) =>
      new NonceManager().recordBundle(
        {
          walletAddress: WALLET,
          chainId: 1,
          executionId: "run-1",
          currentNonce: 7,
          startedAt: new Date(),
          lockToken: "token",
        } as never,
        7,
        {
          hashes: [hash("a")],
          lastTargetBlock: 102,
          workflowId: WORKFLOW,
          node: { id: NODE, name: NODE },
          valueReservationId,
          ...(recorder && {
            inTransaction: (tx: Tx) => recorder.signed(tx, signedBlocks("a")),
          }),
        }
      );
    afterEach(async () => {
      await db
        .delete(orgValueReservations)
        .where(eq(orgValueReservations.organizationId, ORG));
    });

    it.each([
      { reserved: false, recorded: false },
      { reserved: false, recorded: true },
      { reserved: true, recorded: false },
      { reserved: true, recorded: true },
    ])(
      "stores all there is: reservation $reserved, recorder $recorded",
      async ({ reserved, recorded }) => {
        const [held] = reserved ? await reservation() : [];
        const recorder = recorded ? recorderOf("run-1") : undefined;
        if (recorder) {
          await claim(recorder);
        }
        expect(await record(held?.id, recorder)).toEqual([hash("a")]);
        const [pending] = await db
          .select()
          .from(pendingTransactions)
          .where(eq(pendingTransactions.walletAddress, WALLET));
        expect(pending.bundleRuns?.[0]).toMatchObject({
          hashes: [hash("a")],
          ...(held && { valueReservationId: held.id }),
        });
        const linked = await db
          .select()
          .from(orgValueReservations)
          .where(eq(orgValueReservations.organizationId, ORG));
        expect(
          linked.map((row) => [row.bundleNonce, row.bundleChainId])
        ).toEqual(reserved ? [[7, 1]] : []);
        expect((await runs()).map((run) => run.hashes)).toEqual(
          recorded ? [[hash("a")]] : []
        );
      }
    );

    it.each([true, false])(
      "stores nothing when the reservation is another nonce's, recorder %s",
      async (recorded) => {
        const [held] = await reservation({
          bundleChainId: 1,
          bundleWalletAddress: WALLET,
          bundleNonce: 6,
        });
        const recorder = recorded ? recorderOf("run-1") : undefined;
        if (recorder) {
          await claim(recorder);
        }
        await expect(record(held.id, recorder)).rejects.toThrow(
          "recorded at another nonce"
        );
        expect(
          await db
            .select()
            .from(pendingTransactions)
            .where(eq(pendingTransactions.walletAddress, WALLET))
        ).toEqual([]);
        expect((await runs()).map((run) => run.hashes)).toEqual(
          recorded ? [[]] : []
        );
      }
    );
  });

  describe("runs that send nothing", () => {
    const wait = (executionId: string, result = WAITING) =>
      recorderOf(executionId).finish(result);

    it("share a row while the reason stays, each counted once", async () => {
      await wait("run-1");
      await wait("run-2");
      await wait("run-2");
      await wait("run-1");
      const run = await onlyRun();
      expect(run).toMatchObject({
        reason: "too-early",
        runs: 2,
        executionId: "run-2",
      });
      expect(run.lastAt.getTime()).toBeGreaterThan(run.firstAt.getTime());
    });

    it("start a new row after another reason or a bundle", async () => {
      await wait("run-1");
      await wait("run-2", { ...WAITING, paused: true });
      await send("run-3", { result: MISS });
      await wait("run-4", { ...WAITING, paused: true });
      await wait("run-5", { ...WAITING, route: "skipped-in-flight" });
      expect((await runs()).map((run) => [run.reason, run.runs])).toEqual([
        ["too-early", 1],
        ["paused", 1],
        ["cannot-tell", 1],
        ["paused", 1],
        ["earlier-offer-open", 1],
      ]);
    });

    it("lose a run that is repeated and then sends", async () => {
      await wait("run-1");
      await wait("run-2");
      await send("run-2");
      expect((await runs()).map((run) => [run.ref, run.runs])).toEqual([
        [null, 1],
        ["run-2::node-1", 1],
      ]);
      await send("run-1");
      expect((await runs()).map((run) => run.ref)).toEqual([
        "run-2::node-1",
        "run-1::node-1",
      ]);
    });

    it("keep the reason the step noted, unless the bundle went out", async () => {
      const recorder = recorderOf("run-1");
      recorder.notSent("wallet-too-low");
      await recorder.finish({ success: false });
      expect(await onlyRun()).toMatchObject({ reason: "wallet-too-low" });

      // Threw after signing: the row waits for the sweep.
      const thrown = await send("run-2");
      await thrown.finish(undefined);
      expect((await runs())[1]).toMatchObject({
        ref: "run-2::node-1",
        result: null,
        reserveOpen: true,
      });
    });
  });

  describe("the sweep", () => {
    it("reads and writes nothing while the rollout is off", async () => {
      await send("run-1", { result: MISS });
      await age(DAY_MS);
      vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", "off");
      const select = vi.spyOn(db, "select");
      const update = vi.spyOn(db, "update");
      await sweepBundleRuns(new Date(), inAMinute());
      expect(select).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      select.mockRestore();
      update.mockRestore();
      expect(bundleRunRecorder({ sendMode: "bundle" }, {})).toBeUndefined();
      expect(() => recorderOf("run-9")).toThrow("not recorded");
    });

    it("charges a miss that landed later, and leaves its result and offer", async () => {
      await send("run-1", { result: MISS });
      // Three days on: the other sweep stopped looking after one.
      await age(3 * DAY_MS);
      chain({ [hash("a")]: { block: 150 } });
      expect(await sweepBundleRuns(new Date(), inAMinute())).toEqual({
        examined: 1,
        closed: 1,
      });
      expect(await onlyRun()).toMatchObject({
        result: "not-counted",
        reason: "cannot-tell",
        landedLate: true,
        landedBlock: 150,
        reserveOpen: false,
        paidWei: (BigInt(100_000) * BigInt(12) * GWEI).toString(),
        learnedAt: null,
      });
      expect((await steps())[0]?.learnedTipWei).toBeNull();
    });

    // What the step stored, where the hash was mined (its blocks are 101 and 102), and what the row then says.
    const PENDING: BundleStepResult = {
      ...MISS,
      pending: true,
      publicCopy: { hash: hash("a"), accepted: true },
    };
    const copied: Partial<BundleStepResult> = {
      publicCopy: { hash: hash("a"), accepted: true },
    };
    const SAW: BundleStepResult = { ...WIN, transactionHash: hash("a") };
    const SAW_REVERT: BundleStepResult = { ...SAW, success: false };
    const NOT_CHECKED: BundleStepResult = {
      ...MISS,
      notIncludedReason: "not-checked",
    };
    const CUT = undefined;
    const cannotTell = "cannot-tell";
    const landings: [
      string,
      BundleStepResult | undefined,
      number,
      number,
      [string, string | null, boolean],
    ][] = [
      ["cut off", CUT, 101, 1, ["won", null, false]],
      ["cut off", CUT, 101, 0, ["not-counted", "reverted", false]],
      ["cut off", CUT, 150, 1, ["not-counted", cannotTell, true]],
      ["cut off", CUT, 150, 0, ["not-counted", "reverted", true]],
      ["not checked", NOT_CHECKED, 101, 1, ["won", null, false]],
      ["not checked", NOT_CHECKED, 101, 0, ["not-counted", "reverted", false]],
      ["not checked", NOT_CHECKED, 150, 1, ["not-counted", cannotTell, true]],
      ["not checked", NOT_CHECKED, 150, 0, ["not-counted", "reverted", true]],
      ["not picked", MISS, 101, 1, ["not-counted", cannotTell, true]],
      ["not picked", MISS, 101, 0, ["not-counted", cannotTell, true]],
      ["not picked", MISS, 150, 1, ["not-counted", cannotTell, true]],
      ["not picked", MISS, 150, 0, ["not-counted", cannotTell, true]],
      ["won", SAW, 101, 1, ["won", null, false]],
      ["reverted", SAW_REVERT, 101, 0, ["not-counted", "reverted", false]],
      [
        "public won",
        { ...SAW, ...copied },
        110,
        1,
        ["not-counted", "public-won", false],
      ],
      [
        "public lost",
        { ...SAW_REVERT, ...copied },
        110,
        0,
        ["not-counted", "public-lost", false],
      ],
      ["public open", PENDING, 101, 1, ["not-counted", "public-won", false]],
      ["public open", PENDING, 101, 0, ["not-counted", "public-lost", false]],
      ["public open", PENDING, 150, 1, ["not-counted", "public-won", false]],
      ["public open", PENDING, 150, 0, ["not-counted", "public-lost", false]],
    ];
    it.each(
      (["bundle", "bundle-and-public"] as const).flatMap((mode) =>
        landings.map(
          ([name, result, block, status, expected]) =>
            [mode, name, block, status, result, expected] as const
        )
      )
    )(
      "%s: %s, mined in block %i with status %i",
      async (mode, _name, block, status, result, expected) => {
        const recorder = recorderOf("run-1", {}, mode);
        await claim(recorder);
        await db.transaction((tx) =>
          recorder.signed(tx, signedBlocks("a", "b"))
        );
        if (result) {
          await recorder.finish(result);
        }
        await age(600_000);
        chain({ [hash("a")]: { block, status } });
        await sweepBundleRuns(new Date(), inAMinute());
        const run = await onlyRun();
        expect([run.result, run.reason, run.landedLate]).toEqual(expected);
        expect(run).toMatchObject({
          sendMode: mode,
          reserveOpen: false,
          landedOk: status === 1,
          paidWei: (BigInt(100_000) * BigInt(12) * GWEI).toString(),
          learnedAt: null,
          // Kept in step with the landing where the step had seen one, or its copy was still open.
          ...((result?.included || result?.pending) && {
            sendOutcome: status === 1 ? "included" : "reverted",
          }),
        });
        expect(run.paidAt?.getTime()).toBe(blockTime(block) * 1000);
      }
    );

    it("gives one row at a nonce the cost, the oldest that signed the hash", async () => {
      await send("run-1", { hashes: ["a", "b"], result: MISS });
      await send("run-2", { hashes: ["c", "a"], result: MISS });
      await send("run-3", { hashes: ["d"], result: MISS });
      await age(3_600_000);
      chain({ [hash("a")]: { block: 150 } });
      await sweepBundleRuns(new Date(), inAMinute());
      const rows = await runs();
      expect(rows.map((run) => run.reserveOpen)).toEqual([false, false, false]);
      expect(rows.map((run) => run.paidWei !== null)).toEqual([
        true,
        false,
        false,
      ]);
      expect(rows.map((run) => run.nonceUsedBy)).toEqual([
        null,
        hash("a"),
        hash("a"),
      ]);
    });

    it("decides a run that was cut off: a landing in its blocks is a win", async () => {
      await send("run-1");
      await age(3_600_000);
      chain({ [hash("b")]: { block: 102 } });
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({
        result: "won",
        landedLate: false,
      });
    });

    it("decides a public copy that was mined, from the nonce record after a crash", async () => {
      await send("run-1");
      await nonceRecord([
        { executionId: "run-1", hashes: ["a", "b"], public: "a" },
      ]);
      await age(3_600_000);
      chain({ [hash("a")]: { block: 110, status: 0 } });
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({
        result: "not-counted",
        reason: "public-lost",
        landedLate: false,
        landedOk: false,
        publicHash: hash("a"),
      });
    });

    it.each([
      ["in the nonce record", true],
      ["in its block", false],
    ])(
      "ends a reserve on proof of another use, found %s",
      async (_where, recorded) => {
        await send("run-1", { result: MISS });
        if (recorded) {
          await db.insert(pendingTransactions).values({
            walletAddress: WALLET,
            chainId: 1,
            nonce: 7,
            txHash: hash("e"),
            executionId: "elsewhere",
            status: "confirmed",
          });
        }
        await age(3_600_000);
        chain({ [hash("e")]: { block: 150 } });
        await sweepBundleRuns(new Date(), inAMinute());
        expect(await onlyRun()).toMatchObject({
          reserveOpen: false,
          nonceUsedBy: hash("e"),
          paidWei: null,
          landedHash: null,
        });
      }
    );

    it("waits while the landing is in a block that may still be reorganised", async () => {
      await send("run-1", { result: MISS });
      await age(600_000);
      chain({ [hash("a")]: { block: 200 } }, 200);
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({
        reserveOpen: true,
        paidWei: null,
      });
    });

    it("keeps the reserve without proof", async () => {
      await send("run-1", { result: MISS });
      await age(3_600_000);
      // The nonce is not used.
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({ reserveOpen: true });

      // Used by our hash, whose receipt is missing.
      chain({ [hash("a")]: { block: 150 } });
      h.provider.getTransactionReceipt = async () => null;
      await settleNonce(offer(), { deadline: inAMinute() });
      expect(await onlyRun()).toMatchObject({ reserveOpen: true });
    });

    // The mined count passed the nonce and none of our hashes has a receipt, but the block search fails.
    it.each<[string, number, boolean, (() => void) | undefined]>([
      ["old enough", 600_000, true, undefined],
      ["too young", 540_000, false, undefined],
      [
        "answers from two nodes",
        600_000,
        false,
        () => {
          let calls = 0;
          h.evm.mockImplementation(async () => ({
            manager: {
              executeWithFailover: (read: (provider: unknown) => unknown) => {
                calls += 1;
                return read({ ...h.provider, calls });
              },
            },
          }));
        },
      ],
    ])(
      "a node that dropped its old state, %s",
      async (_why, olderMs, closes, setUp) => {
        await send("run-1", { result: MISS });
        await age(olderMs);
        chain({ [hash("e")]: { block: 150, from: OTHER } });
        noOldState();
        // A recorded hash of another wallet proves nothing by itself.
        await nonceRecord([], { status: "confirmed" });
        setUp?.();
        await sweepBundleRuns(new Date(), inAMinute());
        expect(await onlyRun()).toMatchObject({
          reserveOpen: !closes,
          nonceUsedBy: null,
          paidWei: null,
        });
      }
    );

    // Old enough for the rule above, but a landing of ours is on record: a hidden receipt does not undo it.
    it.each<[string, BundleStepResult, boolean, string | undefined, boolean]>([
      ["its row", WIN, true, undefined, true],
      ["its step, its receipt never read", WIN, false, undefined, true],
      [
        "its step, as a revert",
        { ...WIN, success: false },
        false,
        undefined,
        true,
      ],
      ["the nonce record", MISS, false, "confirmed", true],
      ["both", WIN, true, "confirmed", true],
      ["neither", MISS, false, "dropped", false],
    ])(
      "a node that dropped its old state keeps a landing known to %s",
      async (_name, result, liveRead, status, known) => {
        chain(liveRead ? { [hash("b")]: { block: 102 } } : {});
        await send("run-1", { result });
        if (status) {
          await nonceRecord([{ executionId: "run-1", hashes: ["b"] }], {
            status,
          });
        }
        await age(3_600_000);
        const before = await onlyRun();
        chain({ [hash("b")]: { block: 102 } });
        noOldState();
        await sweepBundleRuns(new Date(), inAMinute());
        expect(await onlyRun()).toMatchObject({
          result: before.result,
          sendOutcome: before.sendOutcome,
          paidWei: before.paidWei,
          landedHash: before.landedHash,
          reserveOpen: known,
        });
      }
    );

    it.each([
      ["the same hash", "a"],
      ["another hash", "c"],
    ])(
      "a landing of a closed run ends the others at the nonce, which signed %s",
      async (_name, signed) => {
        chain({ [hash("a")]: { block: 101 } });
        await send("run-1", { hashes: ["a"], result: MISS });
        await age(600_000);
        await sweepBundleRuns(new Date(), inAMinute());
        await send("run-2", { hashes: [signed], result: MISS });
        await age(600_000);
        noOldState();
        await sweepBundleRuns(new Date(), inAMinute());
        const [first, second] = await runs();
        expect(first).toMatchObject({
          landedHash: hash("a"),
          nonceUsedBy: null,
        });
        expect(second).toMatchObject({
          reserveOpen: false,
          nonceUsedBy: hash("a"),
          paidWei: null,
        });
      }
    );

    // Not the old state: another read of the search failed, so only a day of tries ends the run.
    describe.each<[string, () => void]>([
      [
        "the block cannot be read",
        () => {
          h.provider.getBlock = () => Promise.reject(new Error("timeout"));
        },
      ],
      [
        "the block is unknown",
        () => {
          h.provider.getBlock = async () => null;
        },
      ],
      [
        "a recent count cannot be read",
        () => {
          h.provider.getTransactionCount = async (_: string, block: number) => {
            if (block > 77 && block < 190) {
              throw new Error("timeout");
            }
            return block < 102 ? 7 : 8;
          };
        },
      ],
      [
        "the newest count cannot be read again",
        () => {
          let newest = 0;
          h.provider.getTransactionCount = async (_: string, block: number) => {
            newest += block === 197 ? 1 : 0;
            if (newest > 1) {
              throw new Error("timeout");
            }
            return block < 102 ? 7 : 8;
          };
        },
      ],
    ])("%s", (_what, fail) => {
      it.each([
        ["an hour", 3_600_000, true],
        ["a day", DAY_MS - 60_000, true],
        ["more than a day", DAY_MS + 60_000, false],
      ])("after %s", async (_age, ms, open) => {
        await send("run-1", { result: MISS });
        await age(ms);
        chain({ [hash("b")]: { block: 102 } });
        const { provider } = h;
        h.provider = { ...provider, getTransactionReceipt: async () => null };
        fail();
        await sweepBundleRuns(new Date(), inAMinute());
        expect(await onlyRun()).toMatchObject({
          reserveOpen: open,
          nonceUsedBy: null,
          paidWei: null,
        });
        if (open) {
          // Its receipt shows later: the cost is not lost.
          h.provider = provider;
          await settleNonce(offer(), { deadline: inAMinute() });
          expect(await onlyRun()).toMatchObject({
            reserveOpen: false,
            landedHash: hash("b"),
          });
        }
      });
    });

    // The count passed the nonce, but the block where it did shows neither us nor another use of it.
    it.each<[string, BundleStepResult, number, boolean]>([
      ["a landing on record, an hour", WIN, 3_600_000, true],
      ["a landing on record, two days", WIN, 2 * DAY_MS, true],
      ["a miss, an hour", MISS, 3_600_000, true],
      // Also a nonce used without a transaction: an authorization signed by the wallet.
      ["a miss, more than a day", MISS, DAY_MS + 60_000, false],
    ])(
      "a block without any use of the nonce is no proof: %s",
      async (_name, result, ms, open) => {
        chain({ [hash("b")]: { block: 102 } });
        await send("run-1", { result });
        const before = await onlyRun();
        await age(ms);
        const healthy = h.provider;
        h.provider = {
          ...healthy,
          getTransactionReceipt: async () => null,
          getBlock: async (block: number) => ({
            number: block,
            timestamp: blockTime(block),
            transactions: [],
            prefetchedTransactions: [],
          }),
        };
        await sweepBundleRuns(new Date(), inAMinute());
        expect(await onlyRun()).toMatchObject({
          result: before.result,
          landedHash: before.landedHash,
          paidWei: before.paidWei,
          nonceUsedBy: null,
          reserveOpen: open,
        });
        if (open) {
          h.provider = healthy;
          await settleNonce(offer(), { deadline: inAMinute() });
          expect(await onlyRun()).toMatchObject({
            landedHash: hash("b"),
            paidWei: expect.any(String),
            reserveOpen: false,
          });
        }
      }
    );

    describe("a step that missed for a day at one nonce", () => {
      const MISSES = 300;
      const bytes = (index: number): string =>
        `0x${index.toString(16).padStart(64, "0")}`;
      // A run every 24 blocks with 3 targets each; the oldest first.
      const first = (index: number): number => 1000 + index * 24;
      const HEAD = first(MISSES) + 50;
      const insertMisses = () =>
        db.insert(bundleStepRuns).values(
          Array.from({ length: MISSES }, (_, index) => {
            const blocks = [0, 1, 2].map((each) => ({
              number: first(index) + each,
              tipWei: GWEI.toString(),
              hash: bytes(index * 3 + each),
            }));
            const at = new Date(Date.now() - (MISSES - index) * 288_000);
            return {
              ref: `run-${index}::${NODE}`,
              organizationId: ORG,
              workflowId: WORKFLOW,
              nodeId: NODE,
              stepName: "Keeper call",
              executionId: `run-${index}`,
              sendMode: "bundle",
              feeMode: "manual" as const,
              walletAddress: WALLET,
              chainId: 1,
              nonce: 7,
              lastTargetBlock: first(index) + 2,
              blocks,
              hashes: blocks.map((block) => block.hash),
              result: "not-counted" as const,
              reason: "cannot-tell" as const,
              sendOutcome: "not-picked",
              reserveOpen: true,
              firstAt: at,
              lastAt: at,
            };
          })
        );
      const LAST = (MISSES - 1) * 3;

      // `full`: how many receipts the whole search may read.
      it.each<
        [string, Record<string, Mined>, string | null, string | null, number]
      >([
        [
          "the newest run landed",
          { [bytes(LAST)]: { block: first(MISSES - 1) } },
          bytes(LAST),
          null,
          1,
        ],
        [
          "an old run's offer landed late",
          { [bytes(30)]: { block: HEAD - 20 } },
          bytes(30),
          null,
          21,
        ],
        [
          "another transaction used the nonce",
          { [hash("e")]: { block: HEAD - 20 } },
          null,
          hash("e"),
          20,
        ],
        [
          "the first run landed unseen, the others signed on a stale node",
          { [bytes(0)]: { block: first(0) } },
          bytes(0),
          null,
          21,
        ],
      ])(
        "closes with few reads: %s",
        async (_name, mined, landed, usedBy, most) => {
          await insertMisses();
          chain(mined, HEAD);
          const receipt = h.provider.getTransactionReceipt as (
            each: string
          ) => Promise<unknown>;
          const reads = vi.fn(receipt);
          h.provider.getTransactionReceipt = reads;
          expect(await settleNonce(offer(), { deadline: inAMinute() })).toBe(
            "closed"
          );
          expect(reads.mock.calls.length).toBeLessThanOrEqual(most);
          const rows = await runs();
          expect(rows.filter((row) => row.reserveOpen)).toEqual([]);
          const paid = rows.filter((row) => row.paidWei !== null);
          expect(paid.map((row) => row.landedHash)).toEqual(
            landed ? [landed] : []
          );
          expect(
            new Set(
              rows
                .filter((row) => !paid.includes(row))
                .map((row) => row.nonceUsedBy)
            )
          ).toEqual(new Set([landed ?? usedBy]));
        }
      );

      // The newest run's first target is block `first(MISSES - 1)`; the nonce is used 10 blocks deep unless said.
      it.each<[string, { kept: number; gap: number; deep?: number }]>([
        [
          "a node without an archive, soon after the last run",
          { kept: 128, gap: 40 },
        ],
        ["a node without an archive, hours after it", { kept: 128, gap: 1200 }],
        // Only the newest run's first target is still in reach.
        ["a node with some old state", { kept: 1000, gap: 300, deep: 200 }],
      ])(
        "needs no older state than there is: %s",
        async (_name, { kept, gap, deep = 10 }) => {
          const head = first(MISSES - 1) + gap;
          for (const [landed, mined] of [
            [null, { [hash("e")]: { block: head - deep } }],
            [bytes(30), { [bytes(30)]: { block: head - deep } }],
          ] as [string | null, Record<string, Mined>][]) {
            await wipe();
            await insertMisses();
            chain(mined, head);
            const { getTransactionCount, getTransactionReceipt } =
              h.provider as Record<
                string,
                (...args: unknown[]) => Promise<unknown>
              >;
            h.provider.getTransactionCount = async (
              _: string,
              block: number
            ) => {
              if (block < head - kept) {
                throw new Error("missing trie node");
              }
              return await getTransactionCount(_, block);
            };
            const reads = vi.fn(getTransactionReceipt);
            h.provider.getTransactionReceipt = reads;
            expect(await settleNonce(offer(), { deadline: inAMinute() })).toBe(
              "closed"
            );
            expect(reads.mock.calls.length).toBeLessThanOrEqual(21);
            const paid = (await runs()).filter((row) => row.paidWei !== null);
            expect(paid.map((row) => row.landedHash)).toEqual(
              landed ? [landed] : []
            );
          }
        }
      );

      it.each<[string, Record<string, Mined>, string | null]>([
        [
          "another transaction used the nonce",
          { [hash("e")]: { block: HEAD - 200 } },
          null,
        ],
        [
          "an old run landed",
          { [bytes(30)]: { block: HEAD - 200 } },
          bytes(30),
        ],
      ])(
        "still closes in time on a slow node without the state it needs: %s",
        async (_name, mined, landed) => {
          await insertMisses();
          await age(600_000);
          chain(mined, HEAD);
          h.provider.getTransactionCount = async (_: string, block: number) => {
            if (block < HEAD - 128) {
              throw new Error("missing trie node");
            }
            return 8;
          };
          const receipt = h.provider.getTransactionReceipt as (
            each: string
          ) => Promise<unknown>;
          const read = new Set<string>();
          h.provider.getTransactionReceipt = async (each: string) => {
            read.add(each);
            await new Promise((resolve) => setTimeout(resolve, 15));
            return await receipt(each);
          };
          // One by one the 900 receipts take 13.5 s.
          expect(
            await settleNonce(offer(), { deadline: Date.now() + 8000 })
          ).toBe("closed");
          // None left out; a landing ends it with its group of 10.
          expect(read.size).toBe(landed ? 870 : MISSES * 3);
          const paid = (await runs()).filter((row) => row.paidWei !== null);
          expect(paid.map((row) => row.landedHash)).toEqual(
            landed ? [landed] : []
          );
        }
      );

      it("closes nothing when the time ends before every receipt is read", async () => {
        await insertMisses();
        chain({ [hash("e")]: { block: HEAD - 200 } }, HEAD);
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        h.provider.getTransactionCount = async (_: string, block: number) => {
          if (block < HEAD - 128) {
            throw new Error("missing trie node");
          }
          return 8;
        };
        let reads = 0;
        h.provider.getTransactionReceipt = async () => {
          reads += 1;
          if (reads === 500) {
            clock.mockReturnValue(now + 120_000);
          }
          return null;
        };
        const ended = await settleNonce(offer(), { deadline: now + 60_000 });
        clock.mockRestore();
        expect(ended).toBe("unread");
        expect(reads).toBe(500);
        expect((await runs()).every((row) => row.reserveOpen)).toBe(true);
      });

      it("reads the hash the nonce record was confirmed with first", async () => {
        await insertMisses();
        await nonceRecord([], { status: "confirmed", txHash: bytes(30) });
        chain({ [bytes(30)]: { block: first(10) } }, HEAD);
        const reads = vi.fn(
          h.provider.getTransactionReceipt as (each: string) => Promise<unknown>
        );
        h.provider.getTransactionReceipt = reads;
        await settleNonce(offer(), { deadline: inAMinute() });
        expect(reads.mock.calls).toEqual([[bytes(30)]]);
      });

      it("reads a landing on record before anything else", async () => {
        await insertMisses();
        await db
          .update(bundleStepRuns)
          .set({ landedHash: bytes(30) })
          .where(eq(bundleStepRuns.ref, `run-10::${NODE}`));
        chain({ [bytes(30)]: { block: first(10) } }, HEAD);
        const reads = vi.fn(
          h.provider.getTransactionReceipt as (each: string) => Promise<unknown>
        );
        h.provider.getTransactionReceipt = reads;
        await settleNonce(offer(), { deadline: inAMinute() });
        expect(reads.mock.calls).toEqual([[bytes(30)]]);
      });

      it("reads every receipt, newest first, when old state is gone", async () => {
        await insertMisses();
        chain({ [bytes(30)]: { block: first(10) } }, HEAD);
        const reads = vi.fn(
          h.provider.getTransactionReceipt as (each: string) => Promise<unknown>
        );
        h.provider.getTransactionReceipt = reads;
        h.provider.getTransactionCount = async (_: string, block: number) => {
          if (block < HEAD - 128) {
            throw new Error("missing trie node");
          }
          return 8;
        };
        expect(await settleNonce(offer(), { deadline: inAMinute() })).toBe(
          "closed"
        );
        expect(reads.mock.calls[0]).toEqual([bytes(LAST)]);
        expect(new Set(reads.mock.calls.flat()).size).toBe(870);
      });
    });

    it("stops the search for another use when the time is up, and decides nothing", async () => {
      await send("run-1", { result: MISS });
      await age(600_000);
      chain({ [hash("e")]: { block: 150, from: OTHER } });
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const searched: number[] = [];
      h.provider.getTransactionCount = async (_: string, block: number) => {
        if (block < 197) {
          searched.push(block);
          clock.mockReturnValue(now + 120_000);
        }
        return block < 150 ? 7 : 8;
      };
      const ended = await settleNonce(offer(), { deadline: now + 60_000 });
      clock.mockRestore();
      expect(ended).toBe("unread");
      expect(searched).toHaveLength(1);
      expect(await onlyRun()).toMatchObject({ reserveOpen: true });
    });

    it.each<[string, boolean, (string | null)[]]>([
      ["goes on after one that fails", false, [null, "not-sent"]],
      ["stops when the time is up", true, ["not-sent", null]],
    ])("giving back unsigned claims %s", async (_name, late, expected) => {
      await claim(recorderOf("run-1"));
      await age(1000);
      await claim(recorderOf("run-2", { nodeId: "node-2" }));
      await age(1_200_000);
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const transaction = db.transaction.bind(db);
      const spy = vi
        .spyOn(db, "transaction")
        .mockImplementationOnce((...args: Parameters<typeof transaction>) => {
          if (!late) {
            return Promise.reject(new Error("lock timeout"));
          }
          clock.mockReturnValue(now + 120_000);
          return transaction(...args);
        });
      await sweepBundleRuns(new Date(now), now + 60_000);
      spy.mockRestore();
      clock.mockRestore();
      expect((await runs()).map((run) => run.result)).toEqual(expected);
    });

    it("leaves a young bundle to its step, and reads an old nonce once an hour", async () => {
      await send("run-1", { result: MISS });
      const sweep = () => sweepBundleRuns(new Date(), inAMinute());
      expect((await sweep()).examined).toBe(0);
      await age(3_600_000);
      expect((await sweep()).examined).toBe(1);
      expect((await sweep()).examined).toBe(1);
      await age(2 * DAY_MS);
      expect((await sweep()).examined).toBe(0);
      await db
        .update(bundleStepRuns)
        .set({ checkedAt: new Date(Date.now() - 2 * 3_600_000) })
        .where(eq(bundleStepRuns.workflowId, WORKFLOW));
      expect((await sweep()).examined).toBe(1);
    });

    it("ends runs that were cut off: unsigned gives its reserve back, signed keeps it", async () => {
      await claim(recorderOf("run-1"), offer());
      await send("run-2", { offer: { nonce: 8 } });
      await age(3_600_000);
      await sweepBundleRuns(new Date(), inAMinute());
      const rows = await runs();
      expect(rows[0]).toMatchObject({
        ref: null,
        countedRefs: ["run-1::node-1"],
        result: "not-sent",
        reserveOpen: false,
      });
      expect(rows[1]).toMatchObject({
        result: "not-counted",
        reason: "cannot-tell",
        reserveOpen: true,
      });
    });

    it("goes on after a nonce that cannot be read", async () => {
      await send("run-1", { result: MISS });
      await send("run-2", {
        result: MISS,
        offer: { nonce: 7, walletAddress: OTHER },
        hashes: ["c"],
      });
      await age(3_600_000);
      chain({ [hash("c")]: { block: 150, from: OTHER } });
      const receipt = h.provider.getTransactionReceipt as (
        each: string
      ) => Promise<unknown>;
      h.provider.getTransactionReceipt = (each: string) =>
        each === hash("c")
          ? receipt(each)
          : Promise.reject(new Error("rpc down"));
      expect(await sweepBundleRuns(new Date(), inAMinute())).toEqual({
        examined: 2,
        closed: 1,
      });
    });
  });

  describe("signed hashes the row does not have", () => {
    // The step claimed and signed, the nonce record has the hashes, the row's write failed.
    async function signedUnseen(recorded = true): Promise<BundleRunRecorder> {
      const recorder = recorderOf("run-1");
      await claim(recorder);
      await recorder.signed(BROKEN_TX, signedBlocks("a", "b"));
      if (recorded) {
        await nonceRecord([{ executionId: "run-1", hashes: ["a", "b"] }]);
      }
      return recorder;
    }
    const ENDS: [string, (recorder: BundleRunRecorder) => Promise<void>][] = [
      ["threw", (recorder) => recorder.finish(undefined)],
      ["failed", (recorder) => recorder.finish({ success: false })],
      [
        "was cut off",
        async () => {
          await age(3_600_000);
          await sweepBundleRuns(new Date(), inAMinute());
        },
      ],
      ["ran again and waited", () => recorderOf("run-1").finish(WAITING)],
    ];
    it.each(ENDS)(
      "keeps the reserve and the hashes of a step that %s",
      async (_name, end) => {
        await end(await signedUnseen());
        expect(await onlyRun()).toMatchObject({
          ref: "run-1::node-1",
          hashes: [hash("a"), hash("b")],
          reserveOpen: true,
        });
      }
    );
    it.each(ENDS)(
      "gives the reserve back when the nonce record is not there: %s",
      async (_name, end) => {
        await end(await signedUnseen(false));
        expect(await onlyRun()).toMatchObject({
          ref: null,
          result: "not-sent",
          reserveOpen: false,
        });
      }
    );

    it("adds the row when the claim failed too", async () => {
      vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("db down"));
      await (await signedUnseen()).finish(undefined);
      expect(await onlyRun()).toMatchObject({
        hashes: [hash("a"), hash("b")],
        reserveOpen: true,
      });
    });

    it("ignores what another step signed at the nonce", async () => {
      const recorder = await signedUnseen(false);
      await nonceRecord([{ executionId: "run-2", hashes: ["c"] }]);
      await recorder.finish(undefined);
      expect(await onlyRun()).toMatchObject({ result: "not-sent" });
    });

    it("finds the cost of a hash only the nonce record has", async () => {
      await send("run-1", { hashes: ["a"], result: MISS });
      await nonceRecord([{ executionId: "run-1", hashes: ["a", "c"] }]);
      await age(3_600_000);
      chain({ [hash("c")]: { block: 150 } });
      await sweepBundleRuns(new Date(), inAMinute());
      const run = await onlyRun();
      expect(run).toMatchObject({ landedHash: hash("c"), reserveOpen: false });
      expect(run.paidWei).not.toBeNull();
      expect(run.hashes).toContain(hash("c"));
    });
  });

  describe("a landing the step saw", () => {
    const SEEN = { ...WIN, transactionHash: hash("a") };
    const cleared: Partial<BundleStepRun> = {
      result: "not-counted",
      reason: "cannot-tell",
      sendOutcome: "not-checked",
      landedHash: null,
      landedBlock: null,
      paidWei: null,
      paidAt: null,
    };
    // Seen in block 101; the chain as it is when the sweep looks.
    it.each<
      [string, Record<string, Mined>, BundleStepResult, Partial<BundleStepRun>]
    >([
      [
        "confirmed",
        { [hash("a")]: { block: 101 } },
        SEEN,
        { result: "won", landedBlock: 101, reserveOpen: false },
      ],
      [
        "another of our hashes",
        { [hash("b")]: { block: 102 } },
        SEEN,
        { result: "won", landedHash: hash("b"), reserveOpen: false },
      ],
      [
        "another of our hashes, reverted",
        { [hash("b")]: { block: 102, status: 0 } },
        SEEN,
        { result: "not-counted", reason: "reverted", reserveOpen: false },
      ],
      [
        "the same hash in another block",
        { [hash("a")]: { block: 102 } },
        SEEN,
        {
          result: "won",
          landedBlock: 102,
          landedLate: false,
          reserveOpen: false,
        },
      ],
      // As when a sweep took the landing back in between.
      [
        "the same hash past its last block",
        { [hash("a")]: { block: 103 } },
        SEEN,
        {
          result: "not-counted",
          reason: "cannot-tell",
          sendOutcome: "included",
          landedBlock: 103,
          landedLate: true,
          reserveOpen: false,
        },
      ],
      [
        "the same hash, now reverted",
        { [hash("a")]: { block: 103, status: 0 } },
        SEEN,
        { result: "not-counted", reason: "reverted", reserveOpen: false },
      ],
      [
        "a revert that now succeeds",
        { [hash("a")]: { block: 102 } },
        { ...SEEN, success: false },
        { result: "won", reason: null, reserveOpen: false },
      ],
      [
        "somebody else's transaction",
        { [hash("e")]: { block: 101 } },
        SEEN,
        { ...cleared, nonceUsedBy: hash("e"), reserveOpen: false },
      ],
      ["the nonce unused again", {}, SEEN, { ...cleared, reserveOpen: true }],
    ])("is corrected: %s", async (_name, now, result, expected) => {
      const status = result.success ? 1 : 0;
      chain({ [hash("a")]: { block: 101, status } }, 101);
      await send("run-1", { result });
      expect(await onlyRun()).toMatchObject({
        landedHash: hash("a"),
        landedBlock: 101,
        landedLate: false,
        reserveOpen: true,
      });
      await age(600_000);
      chain(now);
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject(expected);
    });

    it.each<[string, Record<string, Mined>]>([
      ["the nonce unused again", {}],
      ["another transaction used it", { [hash("e")]: { block: 104 } }],
    ])(
      "leaves no bundle hash or raised tip of a landing taken back: %s",
      async (_name, now) => {
        chain({ [hash("b")]: { block: 102 } }, 102);
        const recorder = await send("run-1");
        recorder.answered(102, [
          { builder: "titan", delivery: "accepted", bundleHash: "0xbb" },
        ] as never);
        await recorder.finish(WIN);
        await age(600_000);
        // The second block's tip, and the bundle it was in.
        expect(await onlyRun()).toMatchObject({
          tipWei: (BigInt(3) * GWEI).toString(),
          bundleHash: "0xbb",
        });
        chain(now);
        await sweepBundleRuns(new Date(), inAMinute());
        expect(await onlyRun()).toMatchObject({
          landedHash: null,
          tipWei: (BigInt(2) * GWEI).toString(),
          bundleHash: null,
        });
      }
    );

    it.each([
      [1, 0, "reverted"],
      [0, 1, "included"],
    ])(
      "says how it ended after the block changed its status from %s to %s",
      async (was, is, sendOutcome) => {
        chain({ [hash("b")]: { block: 102, status: was } }, 102);
        await send("run-1", { result: { ...WIN, success: was === 1 } });
        await age(600_000);
        chain({ [hash("b")]: { block: 103, status: is } });
        await sweepBundleRuns(new Date(), inAMinute());
        expect(await onlyRun()).toMatchObject({
          landedOk: is === 1,
          sendOutcome,
          reserveOpen: false,
        });
      }
    );

    it("is not taken back while its block is too new", async () => {
      chain({ [hash("a")]: { block: 101 } }, 101);
      await send("run-1", { result: SEEN });
      await age(600_000);
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({
        landedBlock: 101,
        result: "won",
        reserveOpen: true,
      });
    });

    it("is not taken back on the word of a node that is a block behind", async () => {
      chain({ [hash("a")]: { block: 101 } }, 102);
      await send("run-1", { result: SEEN });
      await age(600_000);
      h.provider.getTransactionCount = async () => 7;
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({
        landedBlock: 101,
        result: "won",
      });
    });

    it.each<[string, number, Partial<BundleStepRun>]>([
      ["in one of its blocks", 102, { result: "won", landedLate: false }],
      [
        "after its last block",
        104,
        { result: "not-counted", reason: "cannot-tell", landedLate: true },
      ],
    ])(
      "is decided anew after it was taken back: mined again %s",
      async (_name, block, expected) => {
        chain({ [hash("a")]: { block: 101 } }, 101);
        await send("run-1", { result: SEEN });
        await age(600_000);
        for (const mined of [{}, { [hash("a")]: { block } }]) {
          chain(mined);
          await sweepBundleRuns(new Date(), inAMinute());
        }
        expect(await onlyRun()).toMatchObject({
          ...expected,
          sendOutcome: "not-checked",
          landedBlock: block,
          reserveOpen: false,
        });
      }
    );

    // The step said it landed, but its receipt was never read; the last target block is 102.
    it.each<[string, BundleStepResult, number, boolean]>([
      ["a win, its last block too new", SEEN, 104, false],
      ["a win, 3 blocks later", SEEN, 105, true],
      [
        "a revert, its last block too new",
        { ...SEEN, success: false },
        104,
        false,
      ],
      ["a revert, 3 blocks later", { ...SEEN, success: false }, 105, true],
      ["a miss stays one", MISS, 105, false],
      // A public copy can land after the last target: only its nonce tells.
      [
        "a public copy that won",
        { ...SEEN, publicCopy: { hash: hash("a"), accepted: true } },
        111,
        false,
      ],
      [
        "a public copy that reverted",
        {
          ...SEEN,
          success: false,
          publicCopy: { hash: hash("a"), accepted: true },
        },
        111,
        false,
      ],
      [
        "a win beside a copy that never went out",
        { ...SEEN, publicCopy: { hash: hash("a"), accepted: false } },
        105,
        true,
      ],
    ])(
      "is taken back without its block: %s",
      async (_name, result, head, taken) => {
        await send("run-1", { result });
        const before = await onlyRun();
        await age(600_000);
        chain({}, head);
        await sweepBundleRuns(new Date(), inAMinute());
        const {
          result: ended,
          reason,
          sendOutcome,
          reserveOpen,
        } = await onlyRun();
        expect({ ended, reason, sendOutcome, reserveOpen }).toEqual({
          ended: taken ? "not-counted" : before.result,
          reason: taken ? "cannot-tell" : before.reason,
          sendOutcome: taken ? "not-checked" : before.sendOutcome,
          reserveOpen: true,
        });
      }
    );

    it("is not taken from a hash the run did not sign", async () => {
      chain({ [hash("d")]: { block: 101, nonce: 3 } });
      await send("run-1", { result: { ...WIN, transactionHash: hash("d") } });
      expect(await onlyRun()).toMatchObject({
        landedHash: null,
        paidWei: null,
        reserveOpen: true,
      });
    });

    it("leaves the other runs at the nonce open until the sweep", async () => {
      await send("run-1", { hashes: ["a"], result: MISS });
      chain({ [hash("a")]: { block: 101 } });
      await send("run-2", { hashes: ["a"], result: SEEN });
      expect((await runs()).map((run) => run.reserveOpen)).toEqual([
        true,
        true,
      ]);
    });

    it("stays when the sweep had called its run cut off", async () => {
      const recorder = await send("run-1");
      await age(3_600_000);
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({ reason: "cannot-tell" });
      chain({ [hash("b")]: { block: 102 } });
      await recorder.finish(WIN);
      expect(await onlyRun()).toMatchObject({
        result: "won",
        reason: null,
        landedLate: false,
      });
    });
  });

  describe("offers and blocks", () => {
    it.each([
      ["in its own block", 102],
      ["in a later block", 110],
    ])("has the landed transaction's tip, %s", async (_name, block) => {
      await send("run-1", { result: MISS });
      await age(600_000);
      chain({ [hash("b")]: { block } });
      await sweepBundleRuns(new Date(), inAMinute());
      expect((await onlyRun()).tipWei).toBe((BigInt(3) * GWEI).toString());
    });

    it("starts at the first tip that was really signed", async () => {
      const recorder = recorderOf("run-1");
      await claim(recorder);
      await db.transaction((tx) =>
        recorder.signed(tx, signedBlocks("a", "b").slice(1))
      );
      expect(await onlyRun()).toMatchObject({
        tipWei: (BigInt(3) * GWEI).toString(),
        lastTargetBlock: 102,
      });
    });

    it("adds the blocks of a repeat at the same nonce, each once", async () => {
      await send("run-1", { hashes: ["a", "b"] });
      await send("run-1", { hashes: ["a", "c"], result: MISS });
      const run = await onlyRun();
      expect(run.blocks.map((block) => block.hash)).toEqual([
        hash("a"),
        hash("b"),
        hash("c"),
      ]);
      expect(run.hashes).toEqual([hash("a"), hash("b"), hash("c")]);
    });

    it("keeps each builder's answer per block, without its error text", async () => {
      const recorder = await send("run-1");
      recorder.answered(101, [
        { builder: "titan", delivery: "accepted", bundleHash: hash("f") },
        { builder: "other", delivery: "refused", error: "secret" },
        { builder: "slow", delivery: "unknown" },
      ]);
      await recorder.finish(MISS);
      const [first, second] = (await onlyRun()).blocks;
      expect(first).toMatchObject({
        bundleHash: hash("f"),
        answers: [
          { name: "titan", accepted: true },
          { name: "other", accepted: false },
          { name: "slow", accepted: null },
        ],
      });
      expect(second.answers).toBeUndefined();
      expect(JSON.stringify(first)).not.toContain("secret");
    });

    it("gives a repeat that signs at a new nonce a row of its own", async () => {
      await send("run-1", { result: MISS });
      chain({ [hash("c")]: { block: 101, nonce: 8 } });
      await send("run-1", {
        hashes: ["c"],
        offer: { nonce: 8 },
        result: { ...WIN, transactionHash: hash("c") },
      });
      const rows = await runs();
      expect(
        rows.map((run) => [run.ref, run.nonce, run.result, run.reserveOpen])
      ).toEqual([
        ["run-1::node-1", 7, "not-counted", true],
        ["run-1::node-1", 8, "won", true],
      ]);
      expect(rows[1].paidWei).not.toBeNull();
      expect(h.logSystemError).not.toHaveBeenCalled();
    });

    it("says when a claim changed no row", async () => {
      const run = {
        ref: "run-1::node-1",
        organizationId: ORG,
        workflowId: WORKFLOW,
        nodeId: NODE,
        stepName: NODE,
        executionId: "run-1",
        sendMode: "bundle",
        feeMode: "manual" as const,
      };
      expect(await claimRun(run, offer())).toBe("claimed");
      expect(await claimRun(run, offer({ nonce: 8 }))).toBe("claimed");
      await nonceRecord([{ executionId: "run-1", hashes: ["a"] }], {
        nonce: 8,
      });
      expect(await claimRun(run, offer({ nonce: 8 }))).toBe("already-signed");
      expect(await claimRun(run, offer({ nonce: 9 }))).toBe("claimed");
      expect((await runs()).map((each) => [each.nonce, each.hashes])).toEqual([
        [8, [hash("a")]],
        [9, []],
      ]);
    });
  });

  describe("a cut-off run", () => {
    const sweep = () => sweepBundleRuns(new Date(), inAMinute());
    it("is not labelled while its nonce cannot be read, and is won afterwards", async () => {
      await send("run-1");
      await age(16 * 60_000);
      chain({ [hash("a")]: { block: 101 } });
      h.evm.mockRejectedValueOnce(new Error("rpc down"));
      await sweep();
      expect(await onlyRun()).toMatchObject({
        result: null,
        reserveOpen: true,
      });
      await sweep();
      expect(await onlyRun()).toMatchObject({
        result: "won",
        landedLate: false,
      });
    });

    it("is not labelled when the time ran out before its nonce", async () => {
      await send("run-1");
      await age(16 * 60_000);
      const evm = h.evm.getMockImplementation();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      h.evm.mockImplementation((...args: unknown[]) => {
        clock.mockReturnValue(now + 120_000);
        return evm?.(...args);
      });
      chain({ [hash("a")]: { block: 101 } });
      await sweepBundleRuns(new Date(), now + 60_000);
      clock.mockRestore();
      expect(await onlyRun()).toMatchObject({
        result: null,
        reserveOpen: true,
      });
    });

    it("is not labelled past the sweep's limit of nonces", async () => {
      await send("run-0");
      await db.insert(bundleStepRuns).values(
        Array.from({ length: 100 }, (_, index) => ({
          ref: `many-${index}`,
          organizationId: ORG,
          workflowId: WORKFLOW,
          nodeId: NODE,
          stepName: NODE,
          executionId: `many-${index}`,
          sendMode: "bundle",
          feeMode: "manual" as const,
          walletAddress: WALLET,
          chainId: 1,
          nonce: 1000 + index,
          hashes: [hash("c")],
          reserveOpen: true,
        }))
      );
      await age(16 * 60_000);
      await db
        .update(bundleStepRuns)
        .set({ checkedAt: new Date() })
        .where(eq(bundleStepRuns.ref, "run-0::node-1"));
      chain({});
      expect((await sweep()).examined).toBe(100);
      const rows = await runs();
      expect(rows.find((run) => run.nonce === 7)?.result).toBeNull();
      expect(rows.filter((run) => run.reason === "cannot-tell")).toHaveLength(
        100
      );
    });

    it.each([
      [14, null, null],
      [16, "not-sent", "not-counted"],
    ])(
      "ends after 15 minutes, not at %i",
      async (minutes, unsigned, signedResult) => {
        await claim(recorderOf("run-1"));
        await send("run-2", { offer: { nonce: 8 } });
        await age(minutes * 60_000);
        await sweep();
        expect((await runs()).map((run) => run.result)).toEqual([
          unsigned,
          signedResult,
        ]);
      }
    );
  });

  describe("whose landing it is", () => {
    const sweep = () => sweepBundleRuns(new Date(), inAMinute());
    const SAW_A = { ...WIN, transactionHash: hash("a") };
    /** Per run: its result, whether it paid, and what used the nonce instead. */
    const shares = async () =>
      (await runs()).map((run) => [
        run.result,
        run.paidWei !== null,
        run.nonceUsedBy,
      ]);
    const LOST_IT = ["not-counted", false, hash("a")];

    // Both runs signed the same transaction for the same block; run 2 saw it mined.
    it.each(
      [false, true].flatMap((liveRead) =>
        ["cut off", "missed", "not checked", "saw it too"].flatMap((first) =>
          [NODE, "node-2"].map((nodeId) => ({ liveRead, first, nodeId }))
        )
      )
    )(
      "one run pays and wins: receipt read live $liveRead, the older run $first, run 2 in $nodeId",
      async ({ liveRead, first, nodeId }) => {
        const older = await send("run-1", { hashes: ["a"] });
        if (first === "not checked") {
          older.outcome("not-checked");
        }
        if (first !== "cut off") {
          await older.finish(first === "saw it too" ? SAW_A : MISS);
        }
        chain(liveRead ? { [hash("a")]: { block: 101 } } : {});
        await send("run-2", {
          hashes: ["a"],
          result: SAW_A,
          context: { nodeId },
        });
        await age(3_600_000);
        chain({ [hash("a")]: { block: 101 } });
        await sweep();
        const WON = ["won", true, null];
        // Two that saw it: the one whose row has the landing, else the older.
        expect(await shares()).toEqual(
          first === "saw it too" && !liveRead ? [WON, LOST_IT] : [LOST_IT, WON]
        );
        expect((await runs()).every((run) => !run.reserveOpen)).toBe(true);
      }
    );

    it("gives the win to the fourth run after three that missed", async () => {
      for (const execution of ["run-1", "run-2", "run-3"]) {
        await send(execution, { hashes: ["a"], result: MISS });
      }
      await send("run-4", { hashes: ["a"], result: SAW_A });
      await age(3_600_000);
      chain({ [hash("a")]: { block: 101 } });
      await sweep();
      expect(await shares()).toEqual([
        LOST_IT,
        LOST_IT,
        LOST_IT,
        ["won", true, null],
      ]);
    });

    // What each run signed for blocks 101, 102, ... and how its step ended (undefined: cut off); who pays.
    it.each<
      [
        string,
        number,
        [string[], BundleStepResult | undefined][],
        number,
        string,
      ]
    >([
      [
        "its block beats the older run",
        102,
        [
          [["a"], MISS],
          [["c", "a"], undefined],
        ],
        1,
        "won",
      ],
      [
        "its block beats a run that saw it",
        102,
        [
          [["c", "a"], undefined],
          [["a"], SAW_A],
        ],
        0,
        "won",
      ],
      [
        "after both windows, the one that saw it",
        110,
        [
          [["a"], MISS],
          [["a"], SAW_A],
        ],
        1,
        "not-counted",
      ],
      [
        "after both windows, nobody saw it: the one not decided yet",
        110,
        [
          [["a"], MISS],
          [["a"], undefined],
        ],
        1,
        "not-counted",
      ],
      [
        "after both windows, the one that saw this very hash",
        110,
        [
          [["a", "b"], WIN],
          [["a"], SAW_A],
        ],
        1,
        "not-counted",
      ],
      [
        "in both their blocks: the one not decided yet",
        101,
        [
          [["a"], MISS],
          [["a"], undefined],
        ],
        1,
        "won",
      ],
      [
        "in a block of both, after one that every builder refused",
        102,
        [
          [["c", "a"], { ...MISS, builders: [{ name: "t", accepted: false }] }],
          [["a", "a"], undefined],
        ],
        1,
        "won",
      ],
      [
        "both missed: the oldest",
        101,
        [
          [["a"], MISS],
          [["a"], MISS],
        ],
        0,
        "not-counted",
      ],
      [
        "never a run that did not sign it",
        110,
        [
          [["b"], WIN],
          [["a"], MISS],
        ],
        1,
        "not-counted",
      ],
    ])("%s", async (_name, block, sent, payer, result) => {
      for (const [index, [hashes, ended]] of sent.entries()) {
        // What the step saw at the time, before the chain moved.
        chain(
          ended?.transactionHash
            ? { [ended.transactionHash]: { block: 101 } }
            : {}
        );
        await send(`run-${index}`, { hashes, result: ended });
      }
      await age(3_600_000);
      chain({ [hash("a")]: { block } });
      await sweep();
      const rows = await runs();
      expect(rows.map((run) => run.paidWei !== null)).toEqual(
        rows.map((_, index) => index === payer)
      );
      expect(rows[payer].result).toBe(result);
      expect(rows.filter((run) => run.result === "won")).toHaveLength(
        result === "won" ? 1 : 0
      );
    });

    it("stays with a closed run that has it, before one that saw it later", async () => {
      await send("run-1", { hashes: ["a"], result: MISS });
      await age(600_000);
      chain({ [hash("a")]: { block: 101 } });
      await sweep();
      await send("run-2", { hashes: ["a"], result: SAW_A });
      await age(600_000);
      await sweep();
      expect(await shares()).toEqual([["not-counted", true, null], LOST_IT]);
    });

    it("stays with a run that another sweep closed while the chain was read", async () => {
      await send("run-1", { hashes: ["a"], result: MISS });
      await send("run-2", { hashes: ["a"], result: SAW_A });
      await age(600_000);
      chain({ [hash("a")]: { block: 101 } });
      const receipt = h.provider.getTransactionReceipt as (
        each: string
      ) => Promise<unknown>;
      h.provider.getTransactionReceipt = async (each: string) => {
        await db
          .update(bundleStepRuns)
          .set({ reserveOpen: false, landedHash: hash("a"), paidWei: "5" })
          .where(eq(bundleStepRuns.executionId, "run-1"));
        return receipt(each);
      };
      await sweep();
      expect(await shares()).toEqual([["not-counted", true, null], LOST_IT]);
    });

    // Strongest first. Each sign alone, on rows that differ in nothing else.
    const SIGNS: [string, Partial<NewBundleStepRun>][] = [
      [
        "offered it for its block",
        { blocks: [{ number: 101, hash: hash("a"), tipWei: "1" }] },
      ],
      ["shows it", { landedHash: hash("a") }],
      ["saw a landing", { sendOutcome: "included" }],
      ["sent it as its public copy", { publicHash: hash("a") }],
      ["is not decided", { sendOutcome: "not-checked" }],
      ["has no sign", {}],
    ];
    const insertSigned = (
      executionId: string,
      signs: [string, Partial<NewBundleStepRun>][],
      minutes: number
    ) =>
      db.insert(bundleStepRuns).values({
        ref: `${executionId}::${NODE}`,
        organizationId: ORG,
        workflowId: WORKFLOW,
        nodeId: NODE,
        stepName: NODE,
        executionId,
        sendMode: "bundle",
        feeMode: "manual",
        walletAddress: WALLET,
        chainId: 1,
        nonce: 7,
        lastTargetBlock: 102,
        hashes: [hash("a")],
        blocks: [{ number: 101, hash: hash("c"), tipWei: "1" }],
        result: "not-counted",
        reason: "cannot-tell",
        sendOutcome: "not-picked",
        reserveOpen: true,
        firstAt: new Date(Date.now() - minutes * 60_000),
        lastAt: new Date(Date.now() - 600_000),
        // The strongest sign last, so that none below hides it.
        ...Object.assign({}, ...signs.map(([, columns]) => columns).reverse()),
      });
    it.each(
      SIGNS.flatMap(([strong], index) =>
        SIGNS.slice(index + 1).map(([weak], offset) => ({
          strong,
          weak,
          index,
          other: index + 1 + offset,
        }))
      )
    )(
      "goes to a run that $strong before an older one that $weak",
      async ({ index, other }) => {
        await insertSigned("run-1", [SIGNS[other]], 30);
        await insertSigned("run-2", [SIGNS[index]], 20);
        chain({ [hash("a")]: { block: 101 } });
        await sweep();
        expect((await runs()).map((run) => run.paidWei !== null)).toEqual([
          false,
          true,
        ]);
      }
    );
    it.each(SIGNS.slice(0, -1).map(([sign], index) => ({ sign, index })))(
      "goes to a run that $sign before an older one with every weaker sign",
      async ({ index }) => {
        await insertSigned("run-1", SIGNS.slice(index + 1), 30);
        await insertSigned("run-2", [SIGNS[index]], 20);
        chain({ [hash("a")]: { block: 101 } });
        await sweep();
        expect((await runs()).map((run) => run.paidWei !== null)).toEqual([
          false,
          true,
        ]);
      }
    );

    // Run 2 signed the same bytes, and its public copy went out.
    const COPY_OUT: BundleStepResult = {
      ...MISS,
      pending: true,
      publicCopy: { hash: hash("a"), accepted: true },
    };
    it.each(
      [101, 110]
        .flatMap((block) =>
          [NODE, "node-2"].flatMap((nodeId) =>
            ["run-1", "run-2"].flatMap((execution) =>
              [true, false].map((ended) => ({
                block,
                nodeId,
                execution,
                ended,
              }))
            )
          )
        )
        // The same step of the same run has one row only.
        .filter(
          ({ nodeId, execution }) => nodeId !== NODE || execution !== "run-1"
        )
    )(
      "the run with the public copy pays: block $block, step $nodeId of $execution, ended $ended",
      async ({ block, nodeId, execution, ended }) => {
        // With the copy only in the nonce record, run 1 is undecided as well.
        await send("run-1", {
          hashes: ["a"],
          ...(ended && { result: MISS }),
        });
        await send(execution, {
          hashes: ["a"],
          context: { nodeId },
          ...(ended && { result: COPY_OUT }),
        });
        if (!ended) {
          await nonceRecord([
            { executionId: "run-1", hashes: ["a"] },
            {
              executionId: execution,
              hashes: ["a"],
              public: "a",
              node: nodeId,
            },
          ]);
        }
        await age(600_000);
        chain({ [hash("a")]: { block } });
        await sweep();
        const [first, second] = await runs();
        expect(first).toMatchObject({
          reason: "cannot-tell",
          landedLate: false,
          paidWei: null,
          publicHash: null,
        });
        expect(second).toMatchObject({
          reason: "public-won",
          landedLate: false,
          publicHash: hash("a"),
        });
        expect(second.paidWei).not.toBeNull();
      }
    );

    // Run 1 offered it for block 102, and was cut off or missed; run 2 crashed before its blocks were stored.
    it.each([
      ["up to its last target", undefined, 105, 106, 1, "won"],
      ["in its last target", undefined, 106, 106, 1, "won"],
      ["never past it", MISS, 102, 101, 0, "not-counted"],
    ])(
      "a run without stored blocks offered it %s",
      async (_name, ended, block, lastTargetBlock, payer, result) => {
        await send("run-1", { hashes: ["c", "a"], result: ended });
        const crashed = recorderOf("run-2");
        await claim(crashed, offer({ lastTargetBlock }));
        await crashed.signed(BROKEN_TX, signedBlocks("a"));
        await nonceRecord([
          { executionId: "run-1", hashes: ["c", "a"] },
          { executionId: "run-2", hashes: ["a"] },
        ]);
        await age(600_000);
        chain({ [hash("a")]: { block } });
        await sweep();
        const rows = await runs();
        expect(rows[1].blocks).toEqual([]);
        expect(rows.map((run) => run.paidWei !== null)).toEqual([
          payer === 0,
          payer === 1,
        ]);
        expect(rows[payer].result).toBe(result);
      }
    );

    it("does not become a win of a step that ends after another run got it", async () => {
      const slow = await send("run-1", { hashes: ["a"] });
      chain({ [hash("a")]: { block: 101 } });
      await send("run-2", { hashes: ["a"], result: SAW_A });
      await age(600_000);
      await sweep();
      await slow.finish(SAW_A);
      expect(await shares()).toEqual([LOST_IT, ["won", true, null]]);
    });

    // No race either way; landed_hash tells the copy's landing from a builder's.
    it.each([
      ["the copy", "b"],
      ["a builder's bundle", "a"],
    ])(
      "with a public copy out, is public-won for %s",
      async (_name, landed) => {
        await send("run-1", {
          result: {
            ...MISS,
            pending: true,
            publicCopy: { hash: hash("b"), accepted: true },
          },
        });
        await age(600_000);
        chain({ [hash(landed)]: { block: 101 } });
        await sweep();
        expect(await onlyRun()).toMatchObject({
          result: "not-counted",
          reason: "public-won",
          landedHash: hash(landed),
          publicHash: hash("b"),
        });
      }
    );

    it("sweeps with the rollout on for all, and for an organization that left it", async () => {
      for (const rollout of ["all", "orgs:another"]) {
        await wipe();
        vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", `orgs:${ORG}`);
        await send("run-1", { result: MISS });
        await age(600_000);
        chain({ [hash("a")]: { block: 150 } });
        vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", rollout);
        expect(await sweep()).toEqual({ examined: 1, closed: 1 });
      }
    });

    it("keeps the same nonce on another chain apart", async () => {
      await send("run-1", { result: MISS });
      await send("run-2", { result: MISS, offer: { chainId: 11_155_111 } });
      await age(600_000);
      chain({ [hash("a")]: { block: 150 } });
      await settleNonce(offer(), { deadline: inAMinute() });
      expect((await runs()).map((run) => run.reserveOpen)).toEqual([
        false,
        true,
      ]);
    });

    it("takes no public copy from another run at the nonce", async () => {
      await send("run-1", { hashes: ["a"] });
      await nonceRecord([
        { executionId: "run-1", hashes: ["a"] },
        { executionId: "run-2", hashes: ["a"], public: "a" },
      ]);
      await age(600_000);
      chain({ [hash("a")]: { block: 101 } });
      await sweep();
      expect(await onlyRun()).toMatchObject({
        result: "won",
        publicHash: null,
      });
    });

    it.each([
      ["confirmed", false],
      ["pending", true],
      ["dropped", true],
      ["replaced", true],
    ])(
      "takes the hash of a %s nonce record as proof or not",
      async (status, open) => {
        await send("run-1", { result: MISS });
        await nonceRecord([], { status });
        await age(540_000);
        chain({ [hash("e")]: { block: 150 } });
        // Only the recorded hash could prove it: the block cannot be read.
        h.provider.getBlock = async () => null;
        await sweep();
        expect((await onlyRun()).reserveOpen).toBe(open);
      }
    );

    it("searches for another use up to 3 blocks before the head", async () => {
      await send("run-1", { result: MISS });
      await age(540_000);
      chain({ [hash("e")]: { block: 150 } });
      const count = h.provider.getTransactionCount as (
        address: string,
        block: number
      ) => Promise<number>;
      const asked: number[] = [];
      h.provider.getTransactionCount = (address: string, block: number) => {
        asked.push(block);
        return count(address, block);
      };
      await sweep();
      expect(Math.max(...asked)).toBe(197);
      expect((await onlyRun()).reserveOpen).toBe(false);
    });

    it("stores the landed block's bundle hash, and leaves other blocks' answers alone", async () => {
      const recorder = await send("run-1");
      for (const [index, digit] of ["c", "d"].entries()) {
        recorder.answered(101 + index, [
          {
            builder: `b${index}`,
            delivery: "accepted",
            bundleHash: hash(digit),
          },
        ]);
      }
      await recorder.finish(MISS);
      await age(600_000);
      chain({ [hash("b")]: { block: 102 } });
      await sweep();
      const run = await onlyRun();
      expect(run.bundleHash).toBe(hash("d"));
      expect(
        run.blocks.map((block) => block.answers?.map((each) => each.name))
      ).toEqual([["b0"], ["b1"]]);
    });

    it("keeps the first ETH price", async () => {
      const recorder = await send("run-1", { result: MISS });
      h.ethPrice.mockResolvedValue(4000);
      await recorder.finish(MISS);
      expect((await onlyRun()).ethPriceUsd).toBe("3000.5");
    });

    it("keeps a result its landing decided before the step ended", async () => {
      const recorder = await send("run-1");
      await age(600_000);
      chain({ [hash("a")]: { block: 101 } });
      await sweep();
      await recorder.finish(MISS);
      expect(await onlyRun()).toMatchObject({
        result: "won",
        sendOutcome: "included",
        reserveOpen: false,
      });
    });

    it.each([
      [50, 30],
      [30, 50],
    ])(
      "signing twice at one nonce keeps the hashes and the highest cost (%i, then %i gwei)",
      async (first, second) => {
        for (const [digit, fee] of [
          ["a", first],
          ["b", second],
        ] as const) {
          await send("run-1", {
            hashes: [digit],
            offer: { maxFeeWei: BigInt(fee) * GWEI },
          });
        }
        expect(await onlyRun()).toMatchObject({
          hashes: [hash("a"), hash("b")],
          highestCostWei: (BigInt(120_000) * BigInt(50) * GWEI).toString(),
        });
      }
    );

    it("bounds the write inside the nonce record", async () => {
      const recorder = recorderOf("run-1");
      await claim(recorder);
      await db.transaction(async (tx) => {
        await recorder.signed(tx, signedBlocks("a"));
        const [limits] = await tx.execute(
          sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`
        );
        expect(limits).toEqual({ lock: "150ms", statement: "150ms" });
      });
    });
  });

  describe("a repeat that signs again at the nonce", () => {
    it("starts clean after a landing, and keeps its latest target", async () => {
      chain({ [hash("b")]: { block: 102 } });
      await send("run-1", { result: WIN });
      expect(await onlyRun()).toMatchObject({
        result: "won",
        landedBlock: 102,
        sendOutcome: "included",
      });
      await send("run-1", { hashes: ["c"], offer: { lastTargetBlock: 101 } });
      expect(await onlyRun()).toMatchObject({
        result: null,
        reason: null,
        sendOutcome: null,
        landedHash: null,
        landedBlock: null,
        landedOk: null,
        paidWei: null,
        paidAt: null,
        gasUsed: null,
        baseFeeWei: null,
        lastTargetBlock: 102,
        reserveOpen: true,
      });
    });

    it("opens a row again that was closed", async () => {
      await send("run-1", { result: MISS });
      await age(600_000);
      chain({ [hash("e")]: { block: 101 } });
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({
        reserveOpen: false,
        nonceUsedBy: hash("e"),
      });
      await send("run-1", { hashes: ["c"] });
      expect(await onlyRun()).toMatchObject({
        reserveOpen: true,
        settledAt: null,
        nonceUsedBy: null,
      });
    });
  });

  it.each<[boolean | undefined, string, string | null]>([
    [false, "won", null],
    [true, "not-counted", "public-won"],
    [undefined, "not-counted", "public-won"],
  ])(
    "a cut-off run whose public copy was accepted: %s, is %s",
    async (accepted, result, reason) => {
      await send("run-1", { hashes: ["a"] });
      await nonceRecord([
        { executionId: "run-1", hashes: ["a"], public: "a", accepted },
      ]);
      await age(3_600_000);
      chain({ [hash("a")]: { block: 101 } });
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({
        result,
        reason,
        reserveOpen: false,
      });
    }
  );

  it("keeps the blocks and the tip of a step that threw, from the signing", async () => {
    const recorder = recorderOf("run-1");
    await claim(recorder);
    await recorder.signed(BROKEN_TX, signedBlocks("a", "b").slice(1));
    await nonceRecord([{ executionId: "run-1", hashes: ["b"] }]);
    await recorder.finish(undefined);
    expect(await onlyRun()).toMatchObject({
      blocks: [{ number: 102, hash: hash("b") }],
      tipWei: (BigInt(3) * GWEI).toString(),
    });
  });

  it("an open public copy whose nonce another transaction used is no longer open", async () => {
    const recorder = recorderOf("run-1", {}, "bundle-and-public");
    await claim(recorder);
    await db.transaction((tx) => recorder.signed(tx, signedBlocks("a")));
    await recorder.finish({
      success: true,
      included: false,
      pending: true,
      transactionHash: hash("a"),
      publicCopy: { hash: hash("a"), accepted: true },
    });
    expect((await onlyRun()).sendOutcome).toBe("public-pending");
    await age(3_600_000);
    chain({ [hash("e")]: { block: 101 } });
    await sweepBundleRuns(new Date(), inAMinute());
    expect(await onlyRun()).toMatchObject({
      result: "not-counted",
      reason: "cannot-tell",
      sendOutcome: "not-checked",
      nonceUsedBy: hash("e"),
      reserveOpen: false,
    });
  });

  it("ends a claim as not sent, not with the other run that used its nonce", async () => {
    await claim(recorderOf("run-1"));
    await send("run-2", { result: MISS });
    await age(8 * 60_000);
    chain({ [hash("a")]: { block: 101 } });
    await sweepBundleRuns(new Date(), inAMinute());
    expect(
      (await runs()).map((run) => [run.result, run.reserveOpen, run.landedLate])
    ).toEqual([
      [null, true, false],
      ["not-counted", false, true],
    ]);
    await age(8 * 60_000);
    await sweepBundleRuns(new Date(), inAMinute());
    const claimed = (await runs())[0];
    // Like any run that sent nothing: no trace of an offer.
    expect(claimed).toMatchObject({
      result: "not-sent",
      reason: "refused",
      reserveOpen: false,
      ref: null,
      runs: 1,
      countedRefs: ["run-1::node-1"],
      nonceUsedBy: null,
      chainId: null,
      walletAddress: null,
      nonce: null,
      lastTargetBlock: null,
      tipWei: null,
      maxFeeWei: null,
      projectedBaseFeeWei: null,
      gasEstimate: null,
      gasLimit: null,
      highestCostWei: null,
    });
  });

  describe("thousands of misses at one nonce", () => {
    const MANY = 3000;
    beforeEach(async () => {
      await send("run-1", { hashes: ["a"], result: MISS });
      await age(3_600_000);
      await db.execute(sql`
        INSERT INTO bundle_step_runs (id, ref, organization_id, workflow_id, node_id, step_name, execution_id, send_mode,
          fee_mode, first_at, last_at, result, reason, send_outcome, chain_id, wallet_address, nonce, hashes, blocks,
          last_target_block, tip_wei, reserve_open)
        SELECT id || '-' || n, ref || '-' || n, organization_id, workflow_id, node_id, step_name, execution_id, send_mode,
          fee_mode, first_at + n * interval '1 ms', last_at, result, reason, send_outcome, chain_id, wallet_address, nonce,
          hashes, blocks, last_target_block, tip_wei, true
        FROM bundle_step_runs, generate_series(1, ${MANY - 1}) AS n WHERE workflow_id = ${WORKFLOW}`);
    });
    const count = async (where: ReturnType<typeof sql>): Promise<number> => {
      const [row] = await db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM bundle_step_runs WHERE workflow_id = ${WORKFLOW} AND ${where}`
      );
      return row.n;
    };

    it.each<[string, number]>([
      ["a", 1],
      ["e", 0],
    ])("closes them all when %s used it, and %i pays", async (used, paid) => {
      chain({ [hash(used)]: { block: 101 } });
      expect(await sweepBundleRuns(new Date(), inAMinute())).toEqual({
        examined: 1,
        closed: 1,
      });
      expect(await count(sql`reserve_open`)).toBe(0);
      expect(await count(sql`paid_wei IS NOT NULL`)).toBe(paid);
      expect(await count(sql`nonce_used_by = ${hash(used)}`)).toBe(MANY - paid);
      // The oldest that signed it.
      expect((await runs())[0].paidWei !== null).toBe(paid === 1);
    });

    it("stops when its time ends, the one that pays first, and goes on in the next sweep", async () => {
      chain({ [hash("a")]: { block: 101 } });
      const key = { walletAddress: WALLET, chainId: 1, nonce: 7 };
      const deadline = Date.now() + 60_000;
      // The time ends with the last read of the chain.
      const read = h.provider.getBlock as (block: number) => Promise<unknown>;
      const clock = vi.spyOn(Date, "now");
      h.provider.getBlock = async (block: number) => {
        clock.mockReturnValue(deadline);
        return await read(block);
      };
      try {
        expect(await settleNonce(key, { deadline })).toBe("unread");
      } finally {
        clock.mockRestore();
      }
      expect(await count(sql`reserve_open`)).toBe(MANY - 501);
      expect(await count(sql`paid_wei IS NOT NULL`)).toBe(1);
      expect(await sweepBundleRuns(new Date(), inAMinute())).toMatchObject({
        closed: 1,
      });
      expect(await count(sql`reserve_open`)).toBe(0);
      expect(await count(sql`paid_wei IS NOT NULL`)).toBe(1);
      expect(await count(sql`nonce_used_by = ${hash("a")}`)).toBe(MANY - 1);
    });

    it("goes on after another transaction used it", async () => {
      chain({ [hash("e")]: { block: 101 } });
      await sweepBundleRuns(new Date(), inAMinute());
      // As when the time had ended after the first row.
      await db.execute(
        sql`UPDATE bundle_step_runs SET reserve_open = true, nonce_used_by = NULL, settled_at = NULL
          WHERE workflow_id = ${WORKFLOW} AND ref <> 'run-1::node-1'`
      );
      expect(await sweepBundleRuns(new Date(), inAMinute())).toMatchObject({
        closed: 1,
      });
      expect(await count(sql`reserve_open`)).toBe(0);
      expect(await count(sql`nonce_used_by = ${hash("e")}`)).toBe(MANY);
    });

    it("writes one row while the nonce is unused", async () => {
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await count(sql`reserve_open`)).toBe(MANY);
      expect(await count(sql`checked_at IS NOT NULL`)).toBe(1);
    });
  });

  // Only an organization's own RPC can say so; the step believed it.
  it("takes back a landing in a block that the chain never reached, after an hour", async () => {
    await send("run-1", { result: WIN });
    await db
      .update(bundleStepRuns)
      .set({ lastTargetBlock: 999_999_999 })
      .where(eq(bundleStepRuns.workflowId, WORKFLOW));
    await age(50 * 60_000);
    await sweepBundleRuns(new Date(), inAMinute());
    expect((await onlyRun()).result).toBe("won");
    await age(11 * 60_000);
    await sweepBundleRuns(new Date(), inAMinute());
    expect(await onlyRun()).toMatchObject({
      result: "not-counted",
      reason: "cannot-tell",
      sendOutcome: "not-checked",
      reserveOpen: true,
    });
  });

  it.each<[string, boolean, boolean]>([
    ["was counted as not sent, and signs", false, true],
    ["was counted as not sent, and its hashes fail too", false, false],
    ["left an unsigned claim, and signs", true, true],
    ["left an unsigned claim, and its hashes fail too", true, false],
  ])(
    "a repeat whose claim failed is one run: the first attempt %s",
    async (_name, claimedBefore, stored) => {
      if (claimedBefore) {
        await claim(recorderOf("run-1"));
      } else {
        await recorderOf("run-1").finish({ success: false, error: "no" });
      }
      const recorder = recorderOf("run-1");
      const spy = vi
        .spyOn(db, "transaction")
        .mockRejectedValueOnce(new Error("lock timeout"));
      await claim(recorder, offer({ nonce: 8 }));
      spy.mockRestore();
      if (stored) {
        await db.transaction((tx) => recorder.signed(tx, signedBlocks("a")));
      } else {
        await recorder.signed(BROKEN_TX, signedBlocks("a"));
      }
      await recorder.finish(MISS);
      expect(await onlyRun()).toMatchObject({
        ref: "run-1::node-1",
        nonce: 8,
        hashes: [hash("a")],
        result: "not-counted",
        reserveOpen: true,
      });
    }
  );

  it("counts that hour for each run, also while newer runs follow", async () => {
    await send("run-1", { result: WIN });
    await age(2 * 3_600_000);
    await send("run-2", { result: WIN });
    await age(10 * 60_000);
    await db
      .update(bundleStepRuns)
      .set({ lastTargetBlock: 999_999_999 })
      .where(eq(bundleStepRuns.workflowId, WORKFLOW));
    await sweepBundleRuns(new Date(), inAMinute());
    expect((await runs()).map((run) => run.result)).toEqual([
      "not-counted",
      "won",
    ]);
  });

  it("keeps the signed row of the first attempt when a repeat's claim failed", async () => {
    await send("run-1", { result: MISS });
    const recorder = recorderOf("run-1");
    const spy = vi
      .spyOn(db, "transaction")
      .mockRejectedValueOnce(new Error("lock timeout"));
    await claim(recorder, offer({ nonce: 8 }));
    spy.mockRestore();
    await db.transaction((tx) => recorder.signed(tx, signedBlocks("c")));
    await recorder.finish(MISS);
    expect(
      (await runs()).map((run) => [run.nonce, run.reserveOpen, run.hashes])
    ).toEqual([
      [7, true, [hash("a"), hash("b")]],
      [8, true, [hash("c")]],
    ]);
  });

  it("stores how a run ended when its claim and the tidying at its end both failed", async () => {
    chain({ [hash("b")]: { block: 102 } });
    const recorder = recorderOf("run-1");
    const down = () =>
      vi
        .spyOn(db, "transaction")
        .mockRejectedValueOnce(new Error("lock timeout"));
    let spy = down();
    await claim(recorder);
    spy.mockRestore();
    await db.transaction((tx) => recorder.signed(tx, signedBlocks("a", "b")));
    spy = down();
    await recorder.finish(WIN);
    spy.mockRestore();
    expect(h.logSystemError.mock.calls.map(([, message]) => message)).toEqual([
      expect.stringContaining("(claim)"),
      expect.stringContaining("(earlier attempt)"),
    ]);
    const run = await onlyRun();
    expect(run).toMatchObject({
      result: "won",
      sendOutcome: "included",
      ethPriceUsd: "3000.5",
      builders: [{ name: "titan", accepted: true }],
    });
    expect(run.paidWei).not.toBeNull();
  });

  it("does not count a run that sent as not sent when its repeat is cut off", async () => {
    await send("run-1", { result: MISS });
    await claim(recorderOf("run-1"), offer({ nonce: 8 }));
    expect(await runs()).toHaveLength(2);
    await age(16 * 60_000);
    await sweepBundleRuns(new Date(), inAMinute());
    expect(await onlyRun()).toMatchObject({
      nonce: 7,
      result: "not-counted",
      reserveOpen: true,
    });
  });

  it("leaves a claim that its repeat renewed while the sweep waited for it", async () => {
    await claim(recorderOf("run-1"));
    await age(16 * 60_000);
    const { id } = await onlyRun();
    await overlap(
      (tx) =>
        tx
          .update(bundleStepRuns)
          .set({ lastAt: new Date() })
          .where(eq(bundleStepRuns.id, id)),
      () => sweepBundleRuns(new Date(), inAMinute())
    );
    expect(await onlyRun()).toMatchObject({
      ref: "run-1::node-1",
      result: null,
      reserveOpen: true,
    });
  });

  it.each<[string, BundleStepResult, Record<string, Mined>, string]>([
    [
      "its bundle landed, the step still saw its copy open",
      {
        success: true,
        included: false,
        pending: true,
        publicCopy: { hash: hash("a"), accepted: true },
      },
      { [hash("a")]: { block: 101 } },
      "included",
    ],
    [
      "its bundle reverted, the step still saw its copy open",
      {
        success: true,
        included: false,
        pending: true,
        publicCopy: { hash: hash("a"), accepted: true },
      },
      { [hash("a")]: { block: 101, status: 0 } },
      "reverted",
    ],
    [
      "another transaction used the nonce, the step still saw its copy open",
      {
        success: true,
        included: false,
        pending: true,
        publicCopy: { hash: hash("a"), accepted: true },
      },
      { [hash("e")]: { block: 101 } },
      "not-checked",
    ],
    [
      "another transaction used the nonce, the step says it won",
      { ...WIN, transactionHash: hash("a") },
      { [hash("e")]: { block: 101 } },
      "not-checked",
    ],
    [
      "another transaction used the nonce, the step says it missed",
      MISS,
      { [hash("e")]: { block: 101 } },
      "not-picked",
    ],
  ])(
    "a step that ends after the sweep closed its row contradicts nothing: %s",
    async (_name, result, mined, sendOutcome) => {
      const recorder = await send("run-1");
      await age(3_600_000);
      chain(mined);
      await sweepBundleRuns(new Date(), inAMinute());
      const closed = await onlyRun();
      expect(closed.reserveOpen).toBe(false);
      await recorder.finish(result);
      expect(await onlyRun()).toMatchObject({
        result: closed.result,
        reason: closed.reason,
        paidWei: closed.paidWei,
        landedHash: closed.landedHash,
        reserveOpen: false,
        sendOutcome,
      });
    }
  );

  describe("a row that opens after the sweep closed the others at its nonce", () => {
    const PAID = {
      result: "won",
      paidWei: (BigInt(100_000) * BigInt(12) * GWEI).toString(),
      landedHash: hash("b"),
      reserveOpen: false,
    };
    const sweep = () => sweepBundleRuns(new Date(), inAMinute());

    it.each([true, false])(
      "keeps its win and cost when its step ends late, its hashes not stored: claimed %s",
      async (claimed) => {
        await send("run-1", { hashes: ["a"], result: MISS });
        await age(3_600_000);
        const recorder = recorderOf("run-2");
        const spy = vi.spyOn(db, "transaction");
        if (!claimed) {
          spy.mockRejectedValueOnce(new Error("lock timeout"));
        }
        await claim(recorder);
        spy.mockRestore();
        await recorder.signed(BROKEN_TX, signedBlocks("a", "b").slice(1));
        await nonceRecord([{ executionId: "run-2", hashes: ["b"] }]);
        chain({ [hash("b")]: { block: 102 } });
        if (claimed) {
          await age(600_000);
        }
        await sweep();
        expect((await runs())[0]).toMatchObject({
          reserveOpen: false,
          nonceUsedBy: hash("b"),
        });
        await recorder.finish(WIN);
        await age(600_000);
        await sweep();
        const rows = await runs();
        expect(rows.find((run) => run.executionId === "run-2")).toMatchObject(
          PAID
        );
        expect(rows.filter((run) => run.paidWei !== null)).toHaveLength(1);
      }
    );

    it("keeps its win and cost when it opens again while the others are closed", async () => {
      await send("run-1", { hashes: ["a"], result: MISS });
      await age(3_600_000);
      const recorder = recorderOf("run-2");
      await claim(recorder);
      await recorder.signed(BROKEN_TX, signedBlocks("a", "b").slice(1));
      await nonceRecord([{ executionId: "run-2", hashes: ["b"] }]);
      await age(600_000);
      chain({ [hash("b")]: { block: 102 } });
      // Its step ends right after the sweep stored its cost.
      const transaction = db.transaction.bind(db);
      let ended = false;
      const spy = vi.spyOn(db, "transaction").mockImplementation((async (
        ...args: Parameters<typeof transaction>
      ) => {
        const answer = await transaction(...args);
        const [row] = await db
          .select()
          .from(bundleStepRuns)
          .where(eq(bundleStepRuns.executionId, "run-2"));
        if (!ended && row?.paidWei) {
          ended = true;
          await recorder.finish(WIN);
        }
        return answer;
      }) as typeof db.transaction);
      await sweep();
      spy.mockRestore();
      expect(ended).toBe(true);
      await age(600_000);
      await sweep();
      const rows = await runs();
      expect(rows.find((run) => run.executionId === "run-2")).toMatchObject(
        PAID
      );
      expect(rows.filter((run) => run.paidWei !== null)).toHaveLength(1);
    });

    it("keeps a cost that another sweep stores while this one waits for the row", async () => {
      await send("run-1", { hashes: ["a", "b"], result: MISS });
      await age(3_600_000);
      chain({ [hash("e")]: { block: 101 } });
      const id = (await onlyRun()).id;
      await overlap(
        (tx) =>
          tx
            .update(bundleStepRuns)
            .set({
              reserveOpen: false,
              result: "won",
              reason: null,
              landedHash: hash("b"),
              paidWei: PAID.paidWei,
            })
            .where(eq(bundleStepRuns.id, id)),
        sweep
      );
      expect(await onlyRun()).toMatchObject({ ...PAID, nonceUsedBy: null });
    });

    it("keeps its cost when its run signs again at the nonce", async () => {
      await send("run-1", { hashes: ["a", "b"], result: WIN });
      await send("run-2", { hashes: ["a", "b"], result: MISS });
      await age(3_600_000);
      chain({ [hash("b")]: { block: 102 } });
      await sweep();
      await send("run-1", { hashes: ["c"] });
      await age(3_600_000);
      await sweep();
      const rows = await runs();
      expect(rows.find((run) => run.executionId === "run-1")).toMatchObject(
        PAID
      );
      expect(rows.filter((run) => run.paidWei !== null)).toHaveLength(1);
    });

    it("keeps its win when the nonce was free again after a deep reorganisation", async () => {
      await send("run-1", { hashes: ["a"], result: MISS });
      await age(3_600_000);
      chain({ [hash("e")]: { block: 101 } });
      await sweep();
      expect((await onlyRun()).nonceUsedBy).toBe(hash("e"));
      chain({ [hash("b")]: { block: 102 } });
      await send("run-2", { hashes: ["a", "b"], result: WIN });
      await age(3_600_000);
      await sweep();
      expect(
        (await runs()).find((run) => run.executionId === "run-2")
      ).toMatchObject(PAID);
    });
  });

  it("searches back from the first of a run's target blocks", async () => {
    await send("run-1", {
      hashes: ["1", "2", "3", "4", "5"],
      result: MISS,
    });
    await age(3_600_000);
    // 62 blocks before the first target, 66 before the last.
    chain({ [hash("e")]: { block: 39 } }, 300);
    await sweepBundleRuns(new Date(), inAMinute());
    expect(await onlyRun()).toMatchObject({
      reserveOpen: false,
      nonceUsedBy: hash("e"),
    });
  });

  const NOT_NOTED = "could not be noted";
  const NOT_READ = "its reserve stays";
  it.each<
    [string, BundleStepResult | undefined, Record<string, Mined>, string[]]
  >([
    ["note a check", MISS, {}, [NOT_NOTED]],
    ["end a run that was cut off", undefined, {}, [NOT_READ, NOT_NOTED]],
    [
      "take back a landing",
      WIN,
      { [hash("b")]: { block: 102 } },
      [NOT_READ, NOT_NOTED],
    ],
  ])(
    "does not wait long for locked rows, and goes on with the other nonces: to %s",
    async (_write, result, mined, warnings) => {
      chain(mined);
      await send("run-1", { result });
      await send("run-2", { offer: { nonce: 8 }, hashes: ["c"], result: MISS });
      await age(3_600_000);
      chain({});
      h.logWarn.mockClear();
      await db.transaction(async (tx) => {
        await tx
          .select()
          .from(bundleStepRuns)
          .where(eq(bundleStepRuns.nonce, 7))
          .for("update");
        expect(await sweepBundleRuns(new Date(), inAMinute())).toMatchObject({
          examined: 2,
        });
      });
      expect(h.logWarn.mock.calls).toEqual(
        warnings.map((text) => [
          expect.stringContaining(text),
          { chain_id: "1", error: "55P03" },
        ])
      );
      const rows = await runs();
      expect(rows.find((row) => row.nonce === 7)?.checkedAt).toBeNull();
      expect(rows.find((row) => row.nonce === 8)?.checkedAt).not.toBeNull();
    }
  );

  it("warns with the database's own code when a nonce cannot be closed", async () => {
    await send("run-1", { result: MISS });
    await age(3_600_000);
    const timeout = new Error("Failed query", {
      cause: Object.assign(new Error("canceling statement"), { code: "57014" }),
    });
    chain({ [hash("e")]: { block: 101 } });
    const spy = vi.spyOn(db, "transaction").mockRejectedValueOnce(timeout);
    try {
      await sweepBundleRuns(new Date(), inAMinute());
      expect(h.logWarn.mock.calls).toEqual([
        [
          expect.stringContaining("its reserve stays"),
          { chain_id: "1", error: "57014" },
        ],
      ]);
    } finally {
      spy.mockRestore();
    }
    expect((await onlyRun()).reserveOpen).toBe(true);
  });

  it("a run takes the new name of its step, and back the note that it is gone", async () => {
    await recorderOf("run-1", { nodeName: "Old" }).finish(WAITING);
    await db
      .update(bundleSteps)
      .set({ goneSince: new Date() })
      .where(eq(bundleSteps.organizationId, ORG));
    await recorderOf("run-2", { nodeName: "New" }).finish(WAITING);
    expect((await steps())[0]).toMatchObject({
      stepName: "New",
      goneSince: null,
    });
    expect((await onlyRun()).stepName).toBe("New");
  });

  describe("shared rows", () => {
    it("are not shared between Bundle and Bundle and public", async () => {
      await recorderOf("run-1").finish(WAITING);
      await recorderOf("run-2", {}, "bundle-and-public").finish(WAITING);
      expect((await runs()).map((run) => [run.sendMode, run.runs])).toEqual([
        ["bundle", 1],
        ["bundle-and-public", 1],
      ]);
    });

    it("remember the newest 50 refs", async () => {
      for (let item = 0; item < 52; item += 1) {
        await recorderOf("run-1", { iterationIndex: item }).finish(WAITING);
      }
      const run = await onlyRun();
      expect(run.runs).toBe(52);
      expect(run.countedRefs).toHaveLength(50);
      expect(run.countedRefs.at(-1)).toBe("run-1:51:node-1");
    });

    it("count a repeat once, also behind newer shared rows", async () => {
      await recorderOf("run-0").finish(WAITING);
      for (let index = 1; index <= 6; index += 1) {
        await recorderOf(`run-${index}`).finish({
          ...WAITING,
          ...(index % 2 === 1 && { paused: true }),
        });
      }
      await recorderOf("run-0").finish(WAITING);
      const total = (await runs()).reduce((sum, run) => sum + run.runs, 0);
      expect(total).toBe(7);
    });

    it("keep refusals with different causes apart, and the same cause together", async () => {
      const refuse = (executionId: string, error?: string) =>
        recorderOf(executionId).finish({ success: false, error });
      await refuse("run-1", "Wallet busy, waited 61 s");
      await refuse("run-2", "Wallet busy, waited 7.5 s");
      await refuse("run-3", "RPC https://rpc.example/v2/secretkey failed");
      await refuse("run-4");
      // Postgres refuses a zero byte.
      await refuse("run-5", `bad ${String.fromCharCode(0)}byte`);
      const rows = await runs();
      expect(rows.map((run) => [run.reason, run.runs])).toEqual([
        ["refused", 2],
        ["refused", 1],
        ["refused", 1],
        ["refused", 1],
      ]);
      expect(rows[3].notSentDetail).toBe("bad byte");
      expect(rows[0].notSentDetail).toBe("Wallet busy, waited # s");
      expect(rows[1].notSentDetail).not.toContain("secretkey");
    });

    it("name a run that is still in them after the last one sends", async () => {
      await recorderOf("run-1").finish(WAITING);
      await recorderOf("run-2").finish(WAITING);
      await send("run-2");
      expect((await runs())[0]).toMatchObject({
        executionId: "run-1",
        runs: 1,
      });
    });

    it("are not joined across organizations", async () => {
      const other = `${ORG}2`;
      await db.insert(organization).values({
        id: other,
        name: "Other",
        slug: other.replaceAll("_", "-"),
        createdAt: new Date(),
      });
      vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", "all");
      await recorderOf("run-1").finish(WAITING);
      await recorderOf("run-2", { organizationId: other }).finish(WAITING);
      expect(
        (await runs()).map((run) => [run.organizationId, run.runs])
      ).toEqual([
        [ORG, 1],
        [other, 1],
      ]);
      await db.delete(organization).where(eq(organization.id, other));
    });

    it("store a step name of at most 200 characters", async () => {
      await recorderOf("run-1", { nodeName: "x".repeat(5000) }).finish(WAITING);
      expect((await onlyRun()).stepName).toHaveLength(200);
      expect((await steps())[0].stepName).toHaveLength(200);
    });
  });

  describe("the purge", () => {
    const NOW = new Date();
    const daysAgo = (days: number): Date =>
      new Date(NOW.getTime() - days * DAY_MS);
    const insertRuns = (rows: Partial<NewBundleStepRun>[]) =>
      db.insert(bundleStepRuns).values(
        rows.map((row) => ({
          organizationId: ORG,
          workflowId: WORKFLOW,
          nodeId: NODE,
          stepName: "Keeper call",
          executionId: "old",
          sendMode: "bundle",
          feeMode: "manual" as const,
          firstAt: row.lastAt,
          ...row,
        }))
      );
    const step = (nodeId = NODE, updatedAt = daysAgo(3)) =>
      db.insert(bundleSteps).values({
        organizationId: ORG,
        workflowId: WORKFLOW,
        nodeId,
        stepName: "Keeper call",
        updatedAt,
      });
    const purge = (over: Partial<Parameters<typeof purgeBundleRuns>[0]> = {}) =>
      purgeBundleRuns({
        windows: new Map([[ORG, 30]]),
        deferred: new Set(),
        now: NOW,
        batchSize: 2,
        dryRun: false,
        isExhausted: () => false,
        ...over,
      });

    it("deletes past the window, in batches, never an open reserve or the last 20 races", async () => {
      await step();
      const races = Array.from({ length: 23 }, (_, index) => ({
        ref: `race-${index}`,
        result: index % 2 ? ("won" as const) : ("lost" as const),
        lastAt: daysAgo(40 + index),
      }));
      await insertRuns([
        ...races,
        ...[1, 2, 3, 4, 5].map(() => ({
          result: "not-sent" as const,
          lastAt: daysAgo(31),
        })),
        {
          ref: "open",
          result: "not-counted",
          reserveOpen: true,
          lastAt: daysAgo(50),
        },
        { ref: "young", result: "not-counted", lastAt: daysAgo(29) },
      ]);
      expect(await purge({ dryRun: true })).toEqual({
        rows: 8,
        budgetExhausted: false,
      });
      expect(await runs()).toHaveLength(30);
      expect(await purge()).toEqual({ rows: 8, budgetExhausted: false });
      const left = (await runs()).map((run) => run.ref);
      expect(left).toHaveLength(22);
      expect(left).toEqual(
        expect.arrayContaining(["open", "young", "race-0", "race-19"])
      );
      expect(left).not.toContain("race-20");
    });

    const OLD_SHARED = {
      id: `${PREFIX}shared`,
      result: "not-sent" as const,
      reason: "too-early" as const,
      runs: 3,
      lastAt: daysAgo(31),
    };

    it.each(["lastAt", "settledAt", "paidAt"] as const)(
      "keeps a row that changes while the purge waits for it: %s",
      async (column) => {
        await insertRuns([OLD_SHARED]);
        await overlap(
          (tx) =>
            tx
              .update(bundleStepRuns)
              .set({ [column]: NOW })
              .where(eq(bundleStepRuns.id, OLD_SHARED.id)),
          () => purge()
        );
        expect(await runs()).toHaveLength(1);
      }
    );

    it("counts a run whose shared row the purge deletes under it in a new row", async () => {
      await insertRuns([OLD_SHARED]);
      await overlap(
        (tx) =>
          tx.delete(bundleStepRuns).where(eq(bundleStepRuns.id, OLD_SHARED.id)),
        () => recorderOf("run-1").finish(WAITING)
      );
      expect(await onlyRun()).toMatchObject({
        reason: "too-early",
        runs: 1,
        countedRefs: ["run-1::node-1"],
      });
    });

    it("keeps at most 90 days, waits after a plan change and stops with the budget", async () => {
      await insertRuns([{ result: "not-sent", lastAt: daysAgo(91) }]);
      const long = { windows: new Map([[ORG, 365]]) };
      expect(await purge({ ...long, deferred: new Set([ORG]) })).toMatchObject({
        rows: 0,
      });
      expect(await purge({ ...long, isExhausted: () => true })).toEqual({
        rows: 0,
        budgetExhausted: true,
      });
      expect(await purge(long)).toMatchObject({ rows: 1 });
    });

    it("deletes and marks nothing in a dry run", async () => {
      await step("removed", daysAgo(60));
      await db
        .update(bundleSteps)
        .set({ goneSince: daysAgo(5) })
        .where(eq(bundleSteps.nodeId, "removed"));
      await step("removed-2", daysAgo(60));
      await insertRuns([{ result: "not-sent", lastAt: daysAgo(40) }]);
      const all = async () => [await runs(), await steps()];
      const before = await all();
      expect(await purge({ dryRun: true })).toMatchObject({ rows: 2 });
      expect(await all()).toEqual(before);
    });

    it("gives each organization its own window, only its own rows, also with the rollout off", async () => {
      vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", "off");
      const others = ["short", "none"].map((name) => `${ORG}-${name}`);
      await db.insert(organization).values(
        others.map((id) => ({
          id,
          name: id,
          slug: id.replaceAll("_", "-"),
          createdAt: new Date(),
        }))
      );
      await insertRuns(
        [ORG, ...others].flatMap((organizationId) =>
          [10, 40].map((days) => ({
            organizationId,
            ref: `${organizationId}-${days}`,
            result: "not-counted" as const,
            lastAt: daysAgo(days),
          }))
        )
      );
      await purge({
        windows: new Map([
          [ORG, 30],
          [others[0], 7],
        ]),
      });
      expect((await runs()).map((run) => run.ref).sort()).toEqual(
        [`${ORG}-10`, `${others[1]}-10`, `${others[1]}-40`].sort()
      );
      for (const id of others) {
        await db.delete(organization).where(eq(organization.id, id));
      }
    });

    it("keeps each step's own last 20 races, with two steps in one workflow", async () => {
      await step();
      await insertRuns([
        ...Array.from({ length: 5 }, (_, at) => ({
          ref: `one-${at}`,
          result: "won" as const,
          lastAt: daysAgo(60 + at),
        })),
        ...Array.from({ length: 20 }, (_, at) => ({
          ref: `two-${at}`,
          nodeId: "node-2",
          result: "won" as const,
          lastAt: daysAgo(40),
        })),
      ]);
      await purge();
      // node-2 has no row in bundle_steps: it is gone and its races age out.
      expect((await runs()).map((run) => run.ref).sort()).toEqual(
        Array.from({ length: 5 }, (_, at) => `one-${at}`)
      );
    });

    it.each([
      [0, 2],
      [999, 1001],
      [1000, 1001],
      [1500, 2500],
    ])(
      "reaches every organization of one window: number %i of %i",
      async (at, of) => {
        await insertRuns([{ ref: "old", lastAt: daysAgo(40) }]);
        const windows = new Map(
          Array.from({ length: of }, (_, index): [string, number] => [
            index === at ? ORG : `made-up-${index}`,
            30,
          ])
        );
        expect(await purge({ windows, dryRun: true })).toMatchObject({
          rows: 1,
        });
        expect(await purge({ windows })).toMatchObject({ rows: 1 });
        expect(await runs()).toEqual([]);
      }
    );

    it.each([true, false])(
      "deletes old runs when the gone steps cannot be marked, then reports it: time left %s",
      async (timeLeft) => {
        await insertRuns([{ ref: "old", lastAt: daysAgo(40) }]);
        const spy = vi
          .spyOn(db, "execute")
          .mockRejectedValueOnce(new Error("statement timeout"));
        let asked = 0;
        // The first question comes before the marking.
        const isExhausted = () => {
          asked += 1;
          return !timeLeft && asked > 1;
        };
        try {
          expect(await purge({ isExhausted })).toEqual({
            rows: timeLeft ? 1 : 0,
            budgetExhausted: !timeLeft,
            stepsError: new Error("statement timeout"),
          });
        } finally {
          spy.mockRestore();
        }
        expect(await runs()).toHaveLength(timeLeft ? 0 : 1);
      }
    );

    it("lets the races of a step that is gone age out", async () => {
      await insertRuns([
        { ref: "race", result: "won", lastAt: daysAgo(40) },
        { ref: "young", result: "won", lastAt: daysAgo(10) },
      ]);
      await purge();
      expect((await runs()).map((run) => run.ref)).toEqual(["young"]);
    });

    it("deletes a step a day after it was first found gone, once its reserves are closed", async () => {
      await step();
      // Last run long ago, gone only now.
      await step("removed", daysAgo(60));
      await insertRuns([
        {
          ref: "open",
          nodeId: "removed",
          reserveOpen: true,
          lastAt: daysAgo(2),
        },
        // Another step's open offer keeps only that step.
        { ref: "other", reserveOpen: true, lastAt: daysAgo(2) },
      ]);
      const stepIds = async () =>
        (
          await db
            .select({ nodeId: bundleSteps.nodeId })
            .from(bundleSteps)
            .where(eq(bundleSteps.workflowId, WORKFLOW))
            .orderBy(asc(bundleSteps.nodeId))
        ).map((row) => row.nodeId);
      const later = (hours: number) => ({
        now: new Date(NOW.getTime() + hours * 3_600_000),
      });
      await purge({ dryRun: true });
      await purge(later(25));
      expect(await stepIds()).toEqual([NODE, "removed"]);
      await purge(later(48));
      // Its offer can still land.
      await purge(later(50));
      expect(await stepIds()).toEqual([NODE, "removed"]);
      await db
        .update(bundleStepRuns)
        .set({ reserveOpen: false })
        .where(eq(bundleStepRuns.ref, "open"));
      await purge(later(51));
      expect(await stepIds()).toEqual([NODE]);
      await db
        .update(bundleStepRuns)
        .set({ reserveOpen: false })
        .where(eq(bundleStepRuns.ref, "other"));

      // Deleted and put back: the day starts again.
      const deleted = (deletedAt: Date | null) =>
        db
          .update(workflows)
          .set({ deletedAt })
          .where(eq(workflows.id, WORKFLOW));
      await deleted(NOW);
      await purge(later(52));
      await deleted(null);
      await purge(later(53));
      await deleted(NOW);
      await purge(later(80));
      expect(await stepIds()).toEqual([NODE]);
      await purge(later(105));
      expect(await stepIds()).toEqual([]);
      await deleted(null);
    });

    it.each(["settledAt", "paidAt"] as const)(
      "keeps an old run until its window has passed since %s",
      async (column) => {
        const old = { result: "not-counted" as const, lastAt: daysAgo(60) };
        await insertRuns([
          { ...old, ref: "recent", [column]: daysAgo(10) },
          { ...old, ref: "past", [column]: daysAgo(31) },
        ]);
        await purge();
        expect((await runs()).map((run) => run.ref)).toEqual(["recent"]);
      }
    );
  });
});
