/**
 * The bundle run tables against a real Postgres: one row per step run, shared
 * rows, the hashes with the nonce record, landings, proof of another use, and
 * the purge. The chain is a stub; only the SQL and the rules are real.
 */
import "dotenv/config";
import { asc, eq, sql } from "drizzle-orm";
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
// tests/setup.ts stubs @/lib/db; this test must read Postgres.
vi.unmock("@/lib/db");

const h = vi.hoisted(() => ({
  provider: {} as Record<string, unknown>,
  logSystemError: vi.fn(),
  ethPrice: vi.fn(),
  evm: vi.fn(),
}));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemError: h.logSystemError,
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
} from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";
import { purgeBundleRuns } from "@/lib/retention/purge-bundle-runs";
import type { BundleOffer } from "@/lib/web3/bundles/run-record";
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
    getTransactionCount: async (_address: string, block: number) =>
      7 + Object.values(mined).filter((each) => each.block <= block).length,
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
  over: Record<string, unknown> = {}
): BundleRunRecorder {
  const recorder = bundleRunRecorder(
    { sendMode: "bundle" },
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
  await recorder.claim(offer(options.offer));
  await db.transaction((tx) =>
    recorder.signed(tx, signedBlocks(...(options.hashes ?? ["a", "b"])))
  );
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

async function wipe(): Promise<void> {
  await db.delete(bundleStepRuns).where(eq(bundleStepRuns.organizationId, ORG));
  await db.delete(bundleSteps).where(eq(bundleSteps.organizationId, ORG));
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
      await recorder.claim(offer());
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
        reserveOpen: false,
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
        "cannot-tell",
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
      await recorderOf("run-1").claim(offer());
      await recorderOf("run-1").claim(offer({ nonce: 8 }));
      expect(await onlyRun()).toMatchObject({ nonce: 8, hashes: [] });
      const signed = await send("run-1", { offer: { nonce: 8 } });
      await recorderOf("run-1").claim(offer({ nonce: 9 }));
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
      await recorder.claim(offer());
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
      await recorder.claim(offer());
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
      await recorder.claim(offer());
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
      await recorder.claim(offer());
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

    it("gives up after a few seconds on a database that does not answer", async () => {
      vi.useFakeTimers();
      const spy = vi
        .spyOn(db, "transaction")
        .mockImplementation(() => new Promise(() => undefined));
      try {
        const claimed = recorderOf("run-1").claim(offer());
        await vi.advanceTimersByTimeAsync(2000);
        await claimed;
        expect(h.logSystemError).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("is undone with the nonce record when that fails", async () => {
      const recorder = recorderOf("run-1");
      await recorder.claim(offer());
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
    await recorder.claim(offer());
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
    await expect(record(true)).rejects.toThrow("undone");
    expect(await onlyRun()).toMatchObject({ hashes: [] });
    await record(false);
    expect(await onlyRun()).toMatchObject({ hashes: [hash("a")] });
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
      expect(
        (await db.select().from(bundleSteps))[0]?.learnedTipWei
      ).toBeNull();
    });

    // What the step stored, where the hash was mined (its blocks are 101 and 102), and what the row then says.
    const PENDING: BundleStepResult = {
      ...MISS,
      pending: true,
      publicCopy: { hash: hash("a"), accepted: true },
    };
    const landings: [
      string,
      BundleStepResult | undefined,
      number,
      number,
      [string, string | null, boolean],
    ][] = [
      ["cut off, in its blocks", undefined, 101, 1, ["won", null, false]],
      [
        "cut off, in its blocks",
        undefined,
        101,
        0,
        ["not-counted", "cannot-tell", false],
      ],
      [
        "cut off, after its blocks",
        undefined,
        150,
        1,
        ["not-counted", "cannot-tell", true],
      ],
      [
        "cut off, after its blocks",
        undefined,
        150,
        0,
        ["not-counted", "cannot-tell", true],
      ],
      [
        "missed, in its blocks",
        MISS,
        101,
        1,
        ["not-counted", "cannot-tell", true],
      ],
      [
        "missed, after its blocks",
        MISS,
        150,
        1,
        ["not-counted", "cannot-tell", true],
      ],
      [
        "missed, after its blocks",
        MISS,
        150,
        0,
        ["not-counted", "cannot-tell", true],
      ],
      [
        "won, cost not read",
        { ...WIN, transactionHash: hash("a") },
        101,
        1,
        ["won", null, false],
      ],
      [
        "public copy open, in its blocks",
        PENDING,
        101,
        1,
        ["not-counted", "public-won", false],
      ],
      [
        "public copy open, after its blocks",
        PENDING,
        150,
        1,
        ["not-counted", "public-won", false],
      ],
      [
        "public copy open, after its blocks",
        PENDING,
        150,
        0,
        ["not-counted", "public-lost", false],
      ],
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
        const recorder = bundleRunRecorder(
          { sendMode: mode },
          {
            organizationId: ORG,
            workflowId: WORKFLOW,
            executionId: "run-1",
            nodeId: NODE,
          }
        );
        await recorder?.claim(offer());
        await db.transaction(
          async (tx) => await recorder?.signed(tx, signedBlocks("a", "b"))
        );
        if (result) {
          await recorder?.finish(result);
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
      await db.insert(pendingTransactions).values({
        walletAddress: WALLET,
        chainId: 1,
        nonce: 7,
        txHash: hash("a"),
        executionId: "run-1",
        workflowId: WORKFLOW,
        status: "pending",
        bundleRuns: [
          {
            executionId: "run-1",
            hashes: [hash("a"), hash("b")],
            signedAt: Date.now(),
            public: { hash: hash("a"), kind: "with-bundle", at: Date.now() },
          },
        ],
      });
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

      // Used, but the node keeps no old counts.
      chain({ [hash("e")]: { block: 150 } });
      h.provider.getTransactionCount = async (_: string, block: number) => {
        if (block < 190) {
          throw new Error("missing trie node");
        }
        return 8;
      };
      await sweepBundleRuns(new Date(), inAMinute());
      expect(await onlyRun()).toMatchObject({ reserveOpen: true });

      // A recorded hash of another wallet proves nothing.
      chain({ [hash("e")]: { block: 150, from: OTHER } });
      h.provider.getBlock = async () => null;
      await db.insert(pendingTransactions).values({
        walletAddress: WALLET,
        chainId: 1,
        nonce: 7,
        txHash: hash("e"),
        executionId: "elsewhere",
        status: "confirmed",
      });
      await settleNonce(offer(), { deadline: inAMinute() });
      expect(await onlyRun()).toMatchObject({ reserveOpen: true });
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
      await recorderOf("run-1").claim(offer());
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

    it("deletes a step that is gone, once its reserves are closed", async () => {
      await step();
      await step("removed");
      await step("just-removed", NOW);
      await insertRuns([
        {
          ref: "open",
          nodeId: "removed",
          reserveOpen: true,
          lastAt: daysAgo(2),
        },
      ]);
      const steps = async () =>
        (
          await db
            .select({ nodeId: bundleSteps.nodeId })
            .from(bundleSteps)
            .where(eq(bundleSteps.workflowId, WORKFLOW))
            .orderBy(asc(bundleSteps.nodeId))
        ).map((row) => row.nodeId);
      await purge();
      expect(await steps()).toEqual(["just-removed", NODE, "removed"]);
      await db
        .update(bundleStepRuns)
        .set({ reserveOpen: false })
        .where(eq(bundleStepRuns.ref, "open"));
      await purge();
      expect(await steps()).toEqual(["just-removed", NODE]);

      await db
        .update(workflows)
        .set({ deletedAt: NOW })
        .where(eq(workflows.id, WORKFLOW));
      await purge();
      expect(await steps()).toEqual(["just-removed"]);
      await db
        .update(workflows)
        .set({ deletedAt: null })
        .where(eq(workflows.id, WORKFLOW));
    });
  });
});
