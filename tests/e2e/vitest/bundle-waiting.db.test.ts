/**
 * Runs whose Send as Bundle step waited for Not before: finalize ends them
 * Skipped with the waiting reason, billed like any other run, and the runs list reads
 * each one's reason key and waiting outputs back. Needs Postgres (DATABASE_URL, migrated).
 */
import "dotenv/config";
import { and, asc, eq, inArray } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts stubs @/lib/db; these tests must read Postgres.
vi.unmock("@/lib/db");
// Every hash a run reports reads back as mined and successful (no RPC here), unless a test says otherwise.
const receipts = vi.hoisted(() => ({
  status: {} as Record<
    string,
    "success" | "reverted" | "not_found" | "timeout"
  >,
}));
vi.mock("@/lib/web3/verify-receipt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/verify-receipt")>()),
  verifyExecutionReceipts: async (
    hashes: { hash: string; chainId: number }[]
  ) => {
    const results = hashes.map((entry) => {
      const status = receipts.status[entry.hash] ?? "success";
      return {
        ...entry,
        verified: status === "success",
        status,
        ...((status === "success" || status === "reverted") && {
          blockNumber: 21_400_500,
          gasUsed: "50000",
        }),
        verifiedAt: new Date().toISOString(),
      };
    });
    return {
      allVerified: results.every((result) => result.verified),
      results,
    };
  },
}));

// The executions list route reads Postgres; only its auth and access checks are stubbed.
// Runs after the reconciler read a run and before it settles it: a late landing's gas added meanwhile.
const lateGas = vi.hoisted(() => ({
  add: undefined as ((executionId: string) => Promise<void>) | undefined,
}));
vi.mock("@/lib/workflow/executor/success-log-facts", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/workflow/executor/success-log-facts")
    >();
  return {
    ...actual,
    loadSuccessLogFacts: async (
      ...args: Parameters<typeof actual.loadSuccessLogFacts>
    ) => {
      const facts = await actual.loadSuccessLogFacts(...args);
      await lateGas.add?.(args[0]);
      return facts;
    },
  };
});

// Every pay-as-you-go refund that took effect (its operator warning), by execution id.
const paygRefunds = vi.hoisted(() => ({ done: [] as string[] }));
vi.mock("@/lib/logging", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logging")>();
  return {
    ...actual,
    logSystemWarn: (...args: Parameters<typeof actual.logSystemWarn>) => {
      if (args[1].startsWith("[PAYG]") && args[3]?.execution_id) {
        paygRefunds.done.push(args[3].execution_id);
      }
      actual.logSystemWarn(...args);
    },
  };
});

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: async () => ({
    userId: USER_ID,
    organizationId: ORG_ID,
    authMethod: "session",
  }),
  authFailureResponse: () => new Response(null, { status: 401 }),
}));
vi.mock("@/lib/workflow/access", () => ({
  getWorkflowAccess: async () => ({ hasFullAccess: true, isDeleted: false }),
}));

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = `bwt_${Date.now().toString(36)}_`;
const USER_ID = `${PREFIX}user`;
const ORG_ID = `${PREFIX}org`;
const OWN_RPC_CONFIG_ID = `${PREFIX}own_rpc`;
const WORKFLOW_ID = `${PREFIX}wf`;

type Db = typeof import("@/lib/db").db;
type Schema = typeof import("@/lib/db/schema");
type Logging = typeof import("@/lib/workflow/executor/logging");
type Keys = typeof import("@/lib/workflow/executor/run-outcome-keys");
type Waiting = typeof import("@/lib/workflow/executor/waiting-runs");
let db: Db;
let schema: Schema;
let logging: Logging;
let keys: Keys;
let waiting: Waiting;
let seq = 0;

const WAITING_OUTPUT = {
  success: true,
  route: "waiting",
  included: false,
  notBefore: 1_796_126_400,
  firstAllowedBlock: 21_400_421,
  latestBlock: 21_400_159,
  sendAheadBlocks: 2,
};

const PUBLIC_WALLET = `0x${"5e".repeat(20)}`;

async function cleanup(): Promise<void> {
  const client = postgres(DATABASE_URL, { max: 1 });
  try {
    await client`DELETE FROM pending_transactions WHERE wallet_address = ${PUBLIC_WALLET}`;
    await client`DELETE FROM gas_credit_usage WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM workflow_execution_logs WHERE execution_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM workflow_executions WHERE workflow_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  } finally {
    await client.end();
  }
}

async function newRun(
  values: Partial<
    typeof import("@/lib/db/schema").workflowExecutions.$inferInsert
  > = {}
): Promise<string> {
  seq += 1;
  const id = `${PREFIX}run${seq}`;
  await db.insert(schema.workflowExecutions).values({
    id,
    workflowId: WORKFLOW_ID,
    userId: USER_ID,
    status: "running",
    ...values,
  });
  return id;
}

async function logStep(
  executionId: string,
  nodeId: string,
  outputRaw: object,
  nodeType = "web3/write-contract",
  extra: {
    status?: "success" | "error" | "running";
    iterationIndex?: number;
    startedAt?: Date;
  } = {}
): Promise<void> {
  await db.insert(schema.workflowExecutionLogs).values({
    executionId,
    nodeId,
    nodeName: nodeId,
    nodeType,
    status: extra.status ?? "success",
    output: outputRaw,
    outputRaw,
    ...(extra.startedAt && { startedAt: extra.startedAt }),
    ...(extra.iterationIndex !== undefined && {
      iterationIndex: extra.iterationIndex,
      forEachNodeId: "loop-1",
    }),
  });
}

async function rowOf(executionId: string) {
  const [row] = await db
    .select()
    .from(schema.workflowExecutions)
    .where(eq(schema.workflowExecutions.id, executionId));
  return row;
}

const HASH = `0x${"ab".repeat(32)}`;

async function finalize(executionId: string) {
  await logging.logWorkflowCompleteDb({
    executionId,
    status: "success",
    startTime: Date.now() - 1000,
  });
  const [row] = await db
    .select()
    .from(schema.workflowExecutions)
    .where(eq(schema.workflowExecutions.id, executionId));
  return row;
}

describe.skipIf(SKIP)("runs that waited for Not before", () => {
  beforeAll(async () => {
    await cleanup();
    vi.resetModules();
    ({ db } = await import("@/lib/db"));
    schema = await import("@/lib/db/schema");
    logging = await import("@/lib/workflow/executor/logging");
    keys = await import("@/lib/workflow/executor/run-outcome-keys");
    waiting = await import("@/lib/workflow/executor/waiting-runs");
    await db.insert(schema.users).values({
      id: USER_ID,
      name: "waiting owner",
      email: `${PREFIX}@waiting.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(schema.organization).values({
      id: ORG_ID,
      name: "Waiting",
      slug: ORG_ID.replaceAll("_", "-"),
      createdAt: new Date(),
    });
    await db.insert(schema.workflows).values({
      id: WORKFLOW_ID,
      name: WORKFLOW_ID,
      userId: USER_ID,
      organizationId: ORG_ID,
      nodes: [],
      edges: [],
    });
  }, 60_000);

  afterAll(async () => {
    await cleanup();
  });

  it("finalizes a waiting run as Skipped with its own reason, billed like any other run", async () => {
    const run = await newRun();
    await logStep(
      run,
      "read-1",
      { success: true, result: "1796126400" },
      "web3/read-contract"
    );
    await logStep(run, "write-1", WAITING_OUTPUT);
    await logStep(run, "cond-1", { result: true }, "Condition");
    await logStep(run, "trigger", { triggerGasUsed: "21000" }, "trigger");
    const row = await finalize(run);
    expect(row.status).toBe("skipped");
    expect(row.error).toBe(keys.RUN_OUTCOME_REASON.waiting);
    expect(row.errorCode).toBe("bundle-waiting");
    expect(row.errorCategory).toBeNull();
    expect(row.errorType).toBeNull();
    expect(row.billable).toBe(true);
    expect(keys.skipReasonOf(row)).toBe("bundle-waiting");
  });

  it("a waiting step beside an HTTP step ends Skipped, billed, with the one waiting code, grouped", async () => {
    const run = await newRun();
    await logStep(run, "write-1", WAITING_OUTPUT);
    await logStep(
      run,
      "http-1",
      { success: true, status: 200 },
      "HTTP Request"
    );
    const row = await finalize(run);
    expect(row.status).toBe("skipped");
    expect(row.billable).toBe(true);
    expect(row.errorCode).toBe("bundle-waiting");
    expect(row.error).toBe(keys.RUN_OUTCOME_REASON.waiting);
    // The reason names the waiting step only.
    expect(row.error).toContain("so that step sent no transaction");
    expect(row.errorCategory).toBeNull();
    // Grouped with the other waiting runs.
    expect(keys.skipReasonOf(row)).toBe("bundle-waiting");
  });

  it("a waiting step beside a normal Write Contract that sent is billed", async () => {
    const run = await newRun();
    await logStep(run, "write-1", WAITING_OUTPUT);
    await logStep(run, "write-2", {
      success: true,
      route: "public",
      transactionHash: HASH,
      chainId: 1,
      gasUsed: "50000",
    });
    const row = await finalize(run);
    expect(row.status).toBe("skipped");
    expect(row.billable).toBe(true);
    expect(row.errorCode).toBe("bundle-waiting");
  });

  it("a waiting step beside only read steps, a protocol read included, is billed too", async () => {
    const run = await newRun();
    await logStep(
      run,
      "read-1",
      { success: true, result: "7" },
      "web3/read-contract"
    );
    await logStep(
      run,
      "aave-1",
      { success: true, healthFactor: "2" },
      "aave-v3/get-user-account-data"
    );
    await logStep(run, "write-1", WAITING_OUTPUT);
    const row = await finalize(run);
    expect(row.status).toBe("skipped");
    expect(row.billable).toBe(true);
    expect(row.errorCode).toBe("bundle-waiting");
  });

  it("a waiting step inside a For Each is billed, with the one waiting code", async () => {
    const run = await newRun();
    await logStep(
      run,
      "loop-1",
      { success: true, arrayLength: 2, maxIterations: 2 },
      "For Each"
    );
    for (const iterationIndex of [0, 1]) {
      await logStep(run, "write-1", WAITING_OUTPUT, "web3/write-contract", {
        iterationIndex,
      });
    }
    const row = await finalize(run);
    expect(row.status).toBe("skipped");
    expect(row.billable).toBe(true);
    expect(row.errorCode).toBe("bundle-waiting");
  });

  it("the SQL bundleSent signal agrees with signalsOfStep, every bundle route included", async () => {
    const { runOutcomeSignalSql } = await import(
      "@/lib/workflow/executor/run-outcome"
    );
    const routes = [
      ...keys.BUNDLE_ROUTES,
      "public",
      "private-relay",
      "waiting",
      "skipped-in-flight",
      "Bundle",
    ];
    const run = await newRun();
    for (const [index, route] of routes.entries()) {
      await logStep(run, `r${index}`, { route });
    }
    // Another step type never carries the signal.
    await logStep(
      run,
      "http",
      { route: keys.BUNDLE_ROUTES[0] },
      "HTTP Request"
    );
    const rows = await db
      .select({
        nodeType: schema.workflowExecutionLogs.nodeType,
        outputRaw: schema.workflowExecutionLogs.outputRaw,
        sql: runOutcomeSignalSql(
          schema.workflowExecutionLogs
        ).bundleSent.mapWith(Boolean),
      })
      .from(schema.workflowExecutionLogs)
      .where(eq(schema.workflowExecutionLogs.executionId, run));
    expect(rows).toHaveLength(routes.length + 1);
    for (const row of rows) {
      const ts = keys.signalsOfStep(row.nodeType, row.outputRaw);
      expect({ output: row.outputRaw, sent: row.sql }).toEqual({
        output: row.outputRaw,
        sent: ts.bundleSent,
      });
    }
    const sent = rows.filter((row) => row.sql).map((row) => row.outputRaw);
    expect(sent).toHaveLength(keys.BUNDLE_ROUTES.length);
    expect(sent).toEqual(
      expect.arrayContaining(keys.BUNDLE_ROUTES.map((route) => ({ route })))
    );
  });

  it("For Each: a first item that waits and a later item whose bundle landed ends success, billed", async () => {
    const run = await newRun();
    await logStep(run, "write-1", WAITING_OUTPUT, "web3/write-contract", {
      iterationIndex: 0,
    });
    await logStep(
      run,
      "write-1",
      {
        success: true,
        route: "bundle",
        included: true,
        transactionHash: HASH,
        chainId: 1,
        gasUsed: "50000",
      },
      "web3/write-contract",
      { iterationIndex: 1 }
    );
    const row = await finalize(run);
    expect(row.status).toBe("success");
    expect(row.error).toBeNull();
    expect(row.errorCode).toBeNull();
    expect(row.billable).toBe(true);
    expect(row.transactionHashes.map((entry) => entry.hash)).toEqual([HASH]);
  });

  it("the reconciler settles an unconfirmed waiting run as a finalize would: Skipped, billed, billable left as it was", async () => {
    const started = new Date(Date.now() - 60 * 60 * 1000);
    const pure = await newRun({ status: "unconfirmed", startedAt: started });
    await logStep(pure, "write-1", WAITING_OUTPUT);
    const mixed = await newRun({ status: "unconfirmed", startedAt: started });
    await logStep(mixed, "write-1", WAITING_OUTPUT);
    await logStep(mixed, "http-1", { status: 200 }, "HTTP Request");
    // A marketplace-exempt run keeps its false: no settle writes billable.
    const exempt = await newRun({
      status: "unconfirmed",
      startedAt: started,
      billable: false,
    });
    await logStep(exempt, "write-1", WAITING_OUTPUT);
    const { reconcileUnconfirmedExecutions } = await import(
      "@/lib/execute/reconcile-executions"
    );
    await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
    for (const run of [pure, mixed]) {
      expect(await rowOf(run)).toMatchObject({
        status: "skipped",
        error: keys.RUN_OUTCOME_REASON.waiting,
        errorCode: "bundle-waiting",
        errorCategory: null,
        billable: true,
      });
    }
    expect(await rowOf(exempt)).toMatchObject({
      status: "skipped",
      errorCode: "bundle-waiting",
      billable: false,
    });
  });

  it("a finalize leaves billable as it was: no flip either way", async () => {
    const exempt = await newRun({ billable: false });
    await logStep(exempt, "write-1", WAITING_OUTPUT);
    expect((await finalize(exempt)).billable).toBe(false);
    const landed = await newRun({ billable: false });
    await logStep(landed, "write-1", {
      success: true,
      route: "bundle",
      included: true,
      transactionHash: HASH,
      chainId: 1,
      gasUsed: "50000",
    });
    const row = await finalize(landed);
    expect(row.status).toBe("success");
    expect(row.billable).toBe(false);
  });

  describe("runs the skip_if_running switch let through (skipSwitchOff)", () => {
    const SKIPPED_IN_FLIGHT = {
      success: true,
      route: "skipped-in-flight",
      included: false,
    };
    const BUSY =
      'Wallet is busy: a run of this workflow already waits to send from 0xabc on chain 1 while a bundle step holds it, so nothing was sent. Send less often from this wallet, or spread the writes over more wallets; for a Block trigger, turn on "Skip if the previous run is still running".';

    async function failBusy(executionId: string) {
      await logStep(
        executionId,
        "write-1",
        { success: false, error: BUSY },
        "web3/write-contract",
        { status: "error" }
      );
      await logging.logWorkflowCompleteDb({
        executionId,
        status: "error",
        error: BUSY,
        startTime: Date.now() - 1000,
      });
      return await rowOf(executionId);
    }

    it("a skip in flight that sent nothing is not billed; the same run not let through is", async () => {
      const through = await newRun({ skipSwitchOff: true });
      await logStep(through, "write-1", SKIPPED_IN_FLIGHT);
      const row = await finalize(through);
      expect(row.status).toBe("skipped");
      expect(keys.skipReasonOf(row)).toBe("bundle-in-flight");
      expect(row.billable).toBe(false);

      const plain = await newRun();
      await logStep(plain, "write-1", SKIPPED_IN_FLIGHT);
      expect((await finalize(plain)).billable).toBe(true);
    });

    it("Wallet is busy with nothing sent is not billed; another failure of such a run is", async () => {
      const busy = await newRun({ skipSwitchOff: true });
      const row = await failBusy(busy);
      expect(row.status).toBe("error");
      expect(row.error).toMatch(/^Wallet is busy: /);
      expect(row.billable).toBe(false);

      const plain = await newRun();
      expect((await failBusy(plain)).billable).toBe(true);

      const other = await newRun({ skipSwitchOff: true });
      await logStep(
        other,
        "write-1",
        { success: false, error: "execution reverted" },
        "web3/write-contract",
        { status: "error" }
      );
      await logging.logWorkflowCompleteDb({
        executionId: other,
        status: "error",
        error: "execution reverted",
        startTime: Date.now() - 1000,
      });
      expect((await rowOf(other)).billable).toBe(true);
    });

    it("a send recorded before the busy refusal (hash, no gas read yet) is billed", async () => {
      const sent = await newRun({ skipSwitchOff: true });
      await logStep(sent, "write-0", {
        success: true,
        transactionHash: HASH,
        chainId: 1,
      });
      expect((await failBusy(sent)).billable).toBe(true);
    });

    it("another step that did work (an order, a message) before the busy refusal is billed", async () => {
      const worked = await newRun({ skipSwitchOff: true });
      await logStep(worked, "trigger", { triggered: true }, "trigger");
      await logStep(
        worked,
        "notify-1",
        { success: true },
        "discord/send-message"
      );
      expect((await failBusy(worked)).billable).toBe(true);
      // The trigger and a Condition do not count.
      const plain = await newRun({ skipSwitchOff: true });
      await logStep(plain, "trigger", { triggered: true }, "trigger");
      await logStep(plain, "cond-1", { result: true }, "Condition");
      expect((await failBusy(plain)).billable).toBe(false);
    });

    it("its own reads bill a run whose step log carries a hash or gas, or that recorded a send, though the caller's lists are empty", async () => {
      const { freeRunBilling } = await import(
        "@/lib/workflow/switch-off-billing"
      );
      const ext = await import("@/lib/db/schema-extensions");
      const busyEnd = {
        status: "error",
        code: null,
        error: BUSY,
        transactionHashes: [],
        gasUsedWei: null,
        factsKnown: true,
      };
      const plain = await newRun({ skipSwitchOff: true });
      expect(await freeRunBilling(plain, busyEnd)).toEqual({ billable: false });
      const hashed = await newRun({ skipSwitchOff: true });
      await logStep(
        hashed,
        "write-0",
        { success: false, transactionHash: HASH },
        "web3/write-contract",
        { status: "error" }
      );
      expect(await freeRunBilling(hashed, busyEnd)).toEqual({});
      const gassed = await newRun({ skipSwitchOff: true });
      await logStep(
        gassed,
        "write-0",
        { success: false, gasUsed: "21000" },
        "web3/write-contract",
        { status: "error" }
      );
      expect(await freeRunBilling(gassed, busyEnd)).toEqual({});
      const recorded = await newRun({ skipSwitchOff: true });
      await db.insert(ext.pendingTransactions).values({
        walletAddress: PUBLIC_WALLET,
        chainId: 1,
        nonce: 991,
        txHash: HASH,
        executionId: recorded,
        status: "pending",
      });
      expect(await freeRunBilling(recorded, busyEnd)).toEqual({});
    });

    it("a run that paid gas stays billed", async () => {
      const paid = await newRun({ skipSwitchOff: true });
      await logStep(paid, "write-1", SKIPPED_IN_FLIGHT);
      await logStep(
        paid,
        "write-0",
        { success: true, gasUsed: "50000" },
        "web3/transfer-funds"
      );
      const row = await finalize(paid);
      expect(row.status).toBe("skipped");
      expect(row.billable).toBe(true);
    });

    it("the reconciler settles such an unconfirmed skip in flight as not billed too", async () => {
      const run = await newRun({
        status: "unconfirmed",
        startedAt: new Date(Date.now() - 60 * 60 * 1000),
        skipSwitchOff: true,
      });
      await logStep(run, "write-1", SKIPPED_IN_FLIGHT);
      const { reconcileUnconfirmedExecutions } = await import(
        "@/lib/execute/reconcile-executions"
      );
      await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
      expect(await rowOf(run)).toMatchObject({
        status: "skipped",
        billable: false,
      });
    });
  });

  it("a skip in flight beside a waiting step keeps the in-flight reason and is billed", async () => {
    const run = await newRun();
    await logStep(run, "write-1", WAITING_OUTPUT);
    await logStep(run, "write-2", {
      success: true,
      route: "skipped-in-flight",
      included: false,
    });
    const row = await finalize(run);
    expect(row.status).toBe("skipped");
    expect(row.error).toBe(keys.RUN_OUTCOME_REASON.skipped);
    expect(row.billable).toBe(true);
    expect(keys.skipReasonOf(row)).toBe("bundle-in-flight");
  });

  it("a skip behind an earlier run's public copy finalizes with its own reason, grouped and billed as a bundle skip", async () => {
    const run = await newRun();
    await logStep(run, "write-1", {
      success: true,
      route: "skipped-in-flight",
      included: false,
      inFlightHash: HASH,
    });
    await logStep(run, "http", { status: 200 }, "HTTP Request");
    const row = await finalize(run);
    expect(row.status).toBe("skipped");
    expect(row.error).toBe(keys.RUN_OUTCOME_REASON.skippedPublicCopy);
    expect(row.errorCode).toBeNull();
    expect(row.billable).toBe(true);
    expect(keys.skipReasonOf(row)).toBe("bundle-in-flight");
  });

  it("the SQL skippedPublicCopy signal agrees with signalsOfStep", async () => {
    const { runOutcomeSignalSql } = await import(
      "@/lib/workflow/executor/run-outcome"
    );
    const outputs = [
      { route: "skipped-in-flight", inFlightHash: HASH },
      { route: "skipped-in-flight", inFlightHash: 7 },
      { route: "skipped-in-flight", inFlightUntilBlock: 9 },
      { route: "bundle", inFlightHash: HASH },
    ];
    const run = await newRun();
    for (const [index, output] of outputs.entries()) {
      await logStep(run, `s${index}`, output);
    }
    await logStep(run, "http", outputs[0], "HTTP Request");
    const rows = await db
      .select({
        nodeType: schema.workflowExecutionLogs.nodeType,
        outputRaw: schema.workflowExecutionLogs.outputRaw,
        sql: runOutcomeSignalSql(
          schema.workflowExecutionLogs
        ).skippedPublicCopy.mapWith(Boolean),
      })
      .from(schema.workflowExecutionLogs)
      .where(eq(schema.workflowExecutionLogs.executionId, run));
    expect(rows).toHaveLength(outputs.length + 1);
    for (const row of rows) {
      const ts = keys.signalsOfStep(row.nodeType, row.outputRaw);
      expect({ output: row.outputRaw, behind: row.sql }).toEqual({
        output: row.outputRaw,
        behind: ts.skippedPublicCopy === true,
      });
    }
    expect(rows.filter((row) => row.sql)).toHaveLength(1);
  });

  it("a step paused by an operator ends the run Skipped with the paused reason and code, neutral, and not billed", async () => {
    const run = await newRun();
    await logStep(run, "trigger", { triggered: true }, "trigger");
    await logStep(run, "write-1", {
      success: true,
      route: "waiting",
      included: false,
      paused: true,
    });
    const row = await finalize(run);
    expect(row.status).toBe("skipped");
    expect(row.error).toBe(keys.RUN_OUTCOME_REASON.paused);
    expect(row.errorCode).toBe("bundle-paused");
    expect(row.errorCategory).toBeNull();
    expect(row.errorType).toBeNull();
    // KeeperHub's pause: the run sent no transaction and paid no gas, so it is free.
    expect(row.billable).toBe(false);
    expect(keys.skipReasonOf(row)).toBe(keys.SKIP_REASON.bundlePaused);
  });

  it("a paused run whose other step did work is billed, though it sent nothing", async () => {
    const run = await newRun();
    await logStep(run, "write-1", {
      success: true,
      route: "waiting",
      included: false,
      paused: true,
    });
    await logStep(
      run,
      "http-1",
      { success: true, status: 200 },
      "HTTP Request"
    );
    const row = await finalize(run);
    expect(row.errorCode).toBe("bundle-paused");
    expect(row.billable).toBe(true);
  });

  it("a paused run whose step reports a gasUsed it cannot read stays billed", async () => {
    const pausedWithGas = async (gasUsed: string) => {
      const run = await newRun();
      await logStep(run, "trigger", { triggered: true }, "trigger");
      await logStep(
        run,
        "read-1",
        { success: true, gasUsed },
        "web3/read-contract"
      );
      await logStep(run, "write-1", {
        success: true,
        route: "waiting",
        included: false,
        paused: true,
      });
      return (await finalize(run)).billable;
    };
    // Unknown facts are billed: a non-numeric or decimal gasUsed counts as gas.
    expect(await pausedWithGas("abc")).toBe(true);
    expect(await pausedWithGas("1.5")).toBe(true);
    expect(await pausedWithGas("0")).toBe(false);
  });

  it("only steps that act or cost bill a paused run: reads and logic beside it keep it free", async () => {
    const pausedWith = async (steps: [string, string][]) => {
      const run = await newRun();
      await logStep(run, "trigger", { triggered: true }, "trigger");
      for (const [nodeId, nodeType] of steps) {
        await logStep(run, nodeId, { success: true }, nodeType);
      }
      await logStep(run, "write-1", {
        success: true,
        route: "waiting",
        included: false,
        paused: true,
      });
      return (await finalize(run)).billable;
    };
    const reads: [string, string][] = [
      ["read-1", "web3/read-contract"],
      ["cond-1", "Condition"],
    ];
    expect(await pausedWith(reads)).toBe(false);
    expect(
      await pausedWith([...reads, ["notify-1", "discord/send-message"]])
    ).toBe(true);
    expect(await pausedWith([["new-1", "someplugin/new-action"]])).toBe(true);
    // An organization with an RPC endpoint of its own: a read may have gone to its server, so it bills; logic does not.
    await db.insert(schema.organizationRpcConfigs).values({
      id: OWN_RPC_CONFIG_ID,
      organizationId: ORG_ID,
      chainId: 8453,
      name: "Own node",
      encryptedUrls: "unused",
    });
    try {
      expect(await pausedWith(reads)).toBe(true);
      expect(await pausedWith([["cond-1", "Condition"]])).toBe(false);
    } finally {
      await db
        .delete(schema.organizationRpcConfigs)
        .where(eq(schema.organizationRpcConfigs.id, OWN_RPC_CONFIG_ID));
    }
    expect(await pausedWith(reads)).toBe(false);
  });

  it("through the reconciler, with the real step registry: a protocol read beside a paused bundle stays free, a protocol write bills", async () => {
    const started = new Date(Date.now() - 60 * 60 * 1000);
    const pausedWith = async (nodeType: string) => {
      const run = await newRun({ status: "unconfirmed", startedAt: started });
      await logStep(run, "proto-1", { success: true }, nodeType);
      await logStep(run, "write-1", {
        success: true,
        route: "waiting",
        included: false,
        paused: true,
      });
      return run;
    };
    const read = await pausedWith("aave-v3/get-user-account-data");
    const write = await pausedWith("aave-v3/supply");
    const { reconcileUnconfirmedExecutions } = await import(
      "@/lib/execute/reconcile-executions"
    );
    await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
    expect(await rowOf(read)).toMatchObject({
      status: "skipped",
      errorCode: "bundle-paused",
      billable: false,
    });
    expect(await rowOf(write)).toMatchObject({
      status: "skipped",
      errorCode: "bundle-paused",
      billable: true,
    });
  });

  it("a step that ran and failed after acting bills a paused run, and so does one with no stored output", async () => {
    const paused = async (extra: () => Promise<void>) => {
      const run = await newRun();
      await logStep(run, "write-1", {
        success: true,
        route: "waiting",
        included: false,
        paused: true,
      });
      await extra.call(null);
      return run;
    };
    const failed = await paused(async () => undefined);
    await logStep(
      failed,
      "risk-1",
      { success: false, error: "model timeout" },
      "web3/assess-risk",
      { status: "error" }
    );
    expect((await finalize(failed)).billable).toBe(true);
    const bare = await newRun();
    await logStep(bare, "write-1", {
      success: true,
      route: "waiting",
      included: false,
      paused: true,
    });
    // A Write Contract that failed with no stored output: its route cannot be read, so it counts.
    await db.insert(schema.workflowExecutionLogs).values({
      executionId: bare,
      nodeId: "write-0",
      nodeName: "write-0",
      nodeType: "web3/write-contract",
      status: "error",
      error: "execution reverted",
    });
    expect((await finalize(bare)).billable).toBe(true);
  });

  it("a failed earlier attempt of the step that then paused leaves the run free; another iteration's or a later failure bills", async () => {
    const at = (seconds: number) =>
      new Date(Date.now() - 60_000 + seconds * 1000);
    const retried = async (
      failure: { iterationIndex?: number; startedAt: Date },
      pause: { iterationIndex?: number; startedAt: Date }
    ) => {
      const run = await newRun();
      await logStep(
        run,
        "write-1",
        { success: false, error: "could not reach the RPC" },
        "web3/write-contract",
        { status: "error", ...failure }
      );
      await logStep(
        run,
        "write-1",
        PAUSED_OUTPUT,
        "web3/write-contract",
        pause
      );
      return (await finalize(run)).billable;
    };
    expect(await retried({ startedAt: at(0) }, { startedAt: at(1) })).toBe(
      false
    );
    expect(
      await retried(
        { iterationIndex: 0, startedAt: at(0) },
        { iterationIndex: 1, startedAt: at(1) }
      )
    ).toBe(true);
    expect(await retried({ startedAt: at(2) }, { startedAt: at(1) })).toBe(
      true
    );
    // A failed attempt of another acting step, before the pause, still bills.
    const other = await newRun();
    await logStep(
      other,
      "write-0",
      { success: false, error: "execution reverted" },
      "web3/write-contract",
      { status: "error", startedAt: at(0) }
    );
    await logStep(other, "write-1", PAUSED_OUTPUT, "web3/write-contract", {
      startedAt: at(1),
    });
    expect((await finalize(other)).billable).toBe(true);
  });

  it("through the reconciler, a step left running (its pod died) bills a paused run unless it neither acts nor costs or is the paused step's cut-off attempt", async () => {
    // Finalize closes running rows first; the reconciler settles them as they are.
    const withRunning = async (nodeType: string) => {
      const run = await newRun({
        status: "unconfirmed",
        startedAt: new Date(Date.now() - 60 * 60 * 1000),
      });
      await logStep(run, "step-1", {}, nodeType, { status: "running" });
      await logStep(run, "write-1", PAUSED_OUTPUT);
      return run;
    };
    const acting = await withRunning("discord/send-message");
    const neutral = await withRunning("web3/read-contract");
    // A cut-off attempt of the bundle step itself (a re-fire), then its paused row: that step's retry.
    const refired = await newRun({
      status: "unconfirmed",
      startedAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    await logStep(refired, "write-1", {}, "web3/write-contract", {
      status: "running",
      startedAt: new Date(Date.now() - 50 * 60 * 1000),
    });
    await logStep(refired, "write-1", PAUSED_OUTPUT, "web3/write-contract", {
      startedAt: new Date(Date.now() - 49 * 60 * 1000),
    });
    const { reconcileUnconfirmedExecutions } = await import(
      "@/lib/execute/reconcile-executions"
    );
    await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
    expect(await rowOf(refired)).toMatchObject({
      errorCode: "bundle-paused",
      billable: false,
    });
    expect(await rowOf(acting)).toMatchObject({
      errorCode: "bundle-paused",
      billable: true,
    });
    expect(await rowOf(neutral)).toMatchObject({
      errorCode: "bundle-paused",
      billable: false,
    });
  });

  const PAUSED_OUTPUT = {
    success: true,
    route: "waiting",
    included: false,
    paused: true,
  };

  const UNREAD_OUTPUT = {
    success: true,
    route: "waiting",
    included: false,
    switchUnread: true,
  };

  it("a step that could not read the bundle switch ends the run Skipped with its own code, neutral, and billed", async () => {
    const run = await newRun();
    await logStep(run, "write-1", UNREAD_OUTPUT);
    const row = await finalize(run);
    expect(row.status).toBe("skipped");
    expect(row.error).toBe(keys.RUN_OUTCOME_REASON.switchUnread);
    expect(row.errorCode).toBe("bundle-switch-unread");
    expect(row.errorCategory).toBeNull();
    expect(row.billable).toBe(true);
    expect(keys.skipReasonOf(row)).toBe(keys.SKIP_REASON.bundleSwitchUnread);
    // With an operator-paused step beside it, still billed: the unread code wins.
    const mixed = await newRun();
    await logStep(mixed, "write-1", PAUSED_OUTPUT);
    await logStep(mixed, "write-2", UNREAD_OUTPUT);
    const mixedRow = await finalize(mixed);
    expect(mixedRow.errorCode).toBe("bundle-switch-unread");
    expect(mixedRow.billable).toBe(true);
    // The reconciler settles it the same way.
    const reconciled = await newRun({
      status: "unconfirmed",
      startedAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    await logStep(reconciled, "write-1", UNREAD_OUTPUT);
    const { reconcileUnconfirmedExecutions } = await import(
      "@/lib/execute/reconcile-executions"
    );
    await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
    expect(await rowOf(reconciled)).toMatchObject({
      status: "skipped",
      errorCode: "bundle-switch-unread",
      billable: true,
    });
  });

  it("a paused run whose other step sent a transaction stays billable; a waiting run stays billable", async () => {
    const sent = await newRun();
    await logStep(sent, "write-1", PAUSED_OUTPUT);
    await logStep(sent, "write-2", {
      success: true,
      route: "public",
      transactionHash: HASH,
      chainId: 1,
      gasUsed: "50000",
    });
    const sentRow = await finalize(sent);
    expect(sentRow.status).toBe("skipped");
    expect(sentRow.errorCode).toBe("bundle-paused");
    expect(sentRow.billable).toBe(true);
    // A sent transaction whose gas is not known yet still counts as work.
    const noGas = await newRun();
    await logStep(noGas, "write-1", PAUSED_OUTPUT);
    await logStep(noGas, "write-2", {
      success: true,
      route: "public",
      transactionHash: HASH,
      chainId: 1,
    });
    const noGasRow = await finalize(noGas);
    expect(noGasRow.errorCode).toBe("bundle-paused");
    expect(noGasRow.billable).toBe(true);
    const waitingRun = await newRun();
    await logStep(waitingRun, "write-1", WAITING_OUTPUT);
    expect((await finalize(waitingRun)).billable).toBe(true);
  });

  it("a paused run that paid gas stays billable, even with no hash listed; the trigger's gas is not the run's", async () => {
    const paid = await newRun();
    await logStep(paid, "write-1", PAUSED_OUTPUT);
    await logStep(
      paid,
      "other-1",
      { success: true, gasUsed: "21000" },
      "web3/transfer-funds"
    );
    const paidRow = await finalize(paid);
    expect(paidRow.errorCode).toBe("bundle-paused");
    expect(paidRow.transactionHashes).toEqual([]);
    expect(paidRow.billable).toBe(true);
    // The gas of the transaction that fired an on-chain trigger was not sent by this run.
    const triggered = await newRun();
    await logStep(triggered, "write-1", PAUSED_OUTPUT);
    await logStep(triggered, "trigger", { triggerGasUsed: "21000" }, "trigger");
    expect((await finalize(triggered)).billable).toBe(false);
  });

  it("the reconciler settles an unconfirmed paused run free, unless it paid gas", async () => {
    const started = new Date(Date.now() - 60 * 60 * 1000);
    const free = await newRun({ status: "unconfirmed", startedAt: started });
    await logStep(free, "write-1", PAUSED_OUTPUT);
    const paid = await newRun({
      status: "unconfirmed",
      startedAt: started,
      gasUsedWei: "21000",
    });
    await logStep(paid, "write-1", PAUSED_OUTPUT);
    const { reconcileUnconfirmedExecutions } = await import(
      "@/lib/execute/reconcile-executions"
    );
    await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
    expect(await rowOf(free)).toMatchObject({
      status: "skipped",
      errorCode: "bundle-paused",
      billable: false,
    });
    expect(await rowOf(paid)).toMatchObject({
      status: "skipped",
      errorCode: "bundle-paused",
      billable: true,
    });
  });

  it("the reconciler does not free a paused run whose gas was added after it read the run; the next pass bills it", async () => {
    const run = await newRun({
      status: "unconfirmed",
      startedAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    await logStep(run, "write-1", PAUSED_OUTPUT);
    lateGas.add = async (executionId) => {
      if (executionId === run) {
        await db
          .update(schema.workflowExecutions)
          .set({ gasUsedWei: "21000" })
          .where(eq(schema.workflowExecutions.id, run));
      }
    };
    const { reconcileUnconfirmedExecutions } = await import(
      "@/lib/execute/reconcile-executions"
    );
    try {
      await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
      expect(await rowOf(run)).toMatchObject({
        status: "unconfirmed",
        billable: true,
      });
    } finally {
      lateGas.add = undefined;
    }
    await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
    expect(await rowOf(run)).toMatchObject({
      status: "skipped",
      errorCode: "bundle-paused",
      billable: true,
    });
  });

  it("a run healed from a spurious error after its paused step's late commit is free too", async () => {
    const run = await newRun({
      status: "error",
      error: "Step did not record completion",
      completedAt: new Date(),
    });
    const [log] = await db
      .insert(schema.workflowExecutionLogs)
      .values({
        executionId: run,
        nodeId: "write-1",
        nodeName: "write-1",
        nodeType: "web3/write-contract",
        status: "running",
      })
      .returning({ id: schema.workflowExecutionLogs.id });
    await logging.logStepCompleteDb({
      logId: log.id,
      executionId: run,
      startTime: Date.now() - 1000,
      status: "success",
      output: PAUSED_OUTPUT,
      outputRaw: PAUSED_OUTPUT,
    });
    expect(await rowOf(run)).toMatchObject({
      status: "skipped",
      errorCode: "bundle-paused",
      billable: false,
    });
  });

  describe("pay-as-you-go charges of paused runs", () => {
    const PAYG_PRICE = "10000";

    async function paygCharge(executionId: string): Promise<void> {
      await db.insert(schema.paygPayments).values({
        organizationId: ORG_ID,
        executionId,
        amountRaw: PAYG_PRICE,
        txHash: `0x${"9a".repeat(32)}`,
        chainId: 8453,
        payerAddress: `0x${"0a".repeat(20)}`,
        treasuryAddress: `0x${"0b".repeat(20)}`,
        status: "settled",
      });
    }

    async function paymentOf(executionId: string) {
      const [row] = await db
        .select()
        .from(schema.paygPayments)
        .where(eq(schema.paygPayments.executionId, executionId));
      return row;
    }

    async function setRunRow(
      executionId: string,
      values: Partial<typeof schema.workflowExecutions.$inferInsert>
    ): Promise<void> {
      await db
        .update(schema.workflowExecutions)
        .set(values)
        .where(eq(schema.workflowExecutions.id, executionId));
    }

    async function reconcile(): Promise<void> {
      const { reconcileUnconfirmedExecutions } = await import(
        "@/lib/execute/reconcile-executions"
      );
      await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
    }

    // The self-heal of a run finalized to a spurious error, as a late step commit runs it.
    async function selfHeal(executionId: string): Promise<void> {
      const [log] = await db
        .insert(schema.workflowExecutionLogs)
        .values({
          executionId,
          nodeId: "write-1",
          nodeName: "write-1",
          nodeType: "web3/write-contract",
          status: "running",
        })
        .returning({ id: schema.workflowExecutionLogs.id });
      await logging.logStepCompleteDb({
        logId: log.id,
        executionId,
        startTime: Date.now() - 1000,
        status: "success",
        output: PAUSED_OUTPUT,
        outputRaw: PAUSED_OUTPUT,
      });
    }

    it("a free paused run gets its charge back once, though finalize, the self-heal and the reconciler each free it", async () => {
      const { getPaygSpentRaw, getPaygUsage } = await import(
        "@/lib/billing/payg/payments"
      );
      const since = new Date(Date.now() - 60 * 60 * 1000);
      const spentBefore = await getPaygSpentRaw(ORG_ID, since);
      const run = await newRun({ status: "unconfirmed", startedAt: since });
      await logStep(run, "write-1", PAUSED_OUTPUT);
      await paygCharge(run);
      expect(await getPaygSpentRaw(ORG_ID, since)).toBe(
        spentBefore + BigInt(PAYG_PRICE)
      );

      await reconcile();
      expect(await rowOf(run)).toMatchObject({
        status: "skipped",
        billable: false,
      });
      expect((await paymentOf(run)).status).toBe("refund_due");

      // Each writer again on the same run, each freeing it: no second refund.
      await setRunRow(run, { status: "running", billable: true });
      expect((await finalize(run)).billable).toBe(false);
      await setRunRow(run, {
        status: "error",
        error: "Step did not record completion",
        billable: true,
      });
      await selfHeal(run);
      expect(await rowOf(run)).toMatchObject({
        status: "skipped",
        billable: false,
      });
      await setRunRow(run, { status: "unconfirmed", billable: true });
      await reconcile();
      expect((await rowOf(run)).billable).toBe(false);

      expect(paygRefunds.done.filter((id) => id === run)).toEqual([run]);
      expect((await paymentOf(run)).status).toBe("refund_due");
      // Caps and usage readers no longer count it.
      expect(await getPaygSpentRaw(ORG_ID, since)).toBe(spentBefore);
      expect(
        await getPaygSpentRaw(ORG_ID, since, undefined, {
          includePending: true,
        })
      ).toBe(spentBefore);
      expect((await getPaygUsage(ORG_ID, since)).spentRaw).toBe(spentBefore);
    });

    // Fails the refund of one run's charge in the database, as a broken statement would.
    async function failRefundsOf(executionId: string | null): Promise<void> {
      const client = postgres(DATABASE_URL, { max: 1 });
      try {
        await client.unsafe(
          "DROP TRIGGER IF EXISTS bwt_fail_refund ON payg_payments"
        );
        if (!executionId) {
          await client.unsafe("DROP FUNCTION IF EXISTS bwt_fail_refund()");
        }
        if (executionId) {
          await client.unsafe(`CREATE OR REPLACE FUNCTION bwt_fail_refund() RETURNS trigger AS $$
            BEGIN
              IF NEW.status = 'refund_due' AND NEW.execution_id = '${executionId}' THEN
                RAISE EXCEPTION 'refund failed on purpose';
              END IF;
              RETURN NEW;
            END $$ LANGUAGE plpgsql`);
          await client.unsafe(
            "CREATE TRIGGER bwt_fail_refund BEFORE UPDATE ON payg_payments FOR EACH ROW EXECUTE FUNCTION bwt_fail_refund()"
          );
        }
      } finally {
        await client.end();
      }
    }

    it("a refund that fails still lets the run end; the reconciler's sweep then owes the charge once", async () => {
      const finalized = await newRun();
      await logStep(finalized, "write-1", PAUSED_OUTPUT);
      await paygCharge(finalized);
      const reconciled = await newRun({
        status: "unconfirmed",
        startedAt: new Date(Date.now() - 60 * 60 * 1000),
      });
      await logStep(reconciled, "write-1", PAUSED_OUTPUT);
      await paygCharge(reconciled);
      const healed = await newRun({
        status: "error",
        error: "Step did not record completion",
        completedAt: new Date(),
      });
      await paygCharge(healed);
      try {
        await failRefundsOf(finalized);
        expect((await finalize(finalized)).billable).toBe(false);
        await failRefundsOf(reconciled);
        await reconcile();
        await failRefundsOf(healed);
        await selfHeal(healed);
        // The billing flip went back alone: each run still ended free.
        expect(await rowOf(finalized)).toMatchObject({
          status: "skipped",
          billable: false,
        });
        expect(await rowOf(reconciled)).toMatchObject({
          status: "skipped",
          billable: false,
        });
        expect(await rowOf(healed)).toMatchObject({
          status: "skipped",
          billable: false,
        });
        for (const run of [finalized, reconciled, healed]) {
          expect((await paymentOf(run)).status).toBe("settled");
          expect(paygRefunds.done).not.toContain(run);
        }
      } finally {
        await failRefundsOf(null);
      }
      const { sweepOwedChargesOfFreeRuns } = await import(
        "@/lib/billing/payg/refund"
      );
      await sweepOwedChargesOfFreeRuns();
      await sweepOwedChargesOfFreeRuns();
      for (const run of [finalized, reconciled, healed]) {
        expect((await paymentOf(run)).status).toBe("refund_due");
        expect(paygRefunds.done.filter((id) => id === run)).toEqual([run]);
      }
    });

    it("a finalized free paused run gets its charge back", async () => {
      const run = await newRun();
      await logStep(run, "write-1", PAUSED_OUTPUT);
      await paygCharge(run);
      expect((await finalize(run)).billable).toBe(false);
      expect((await paymentOf(run)).status).toBe("refund_due");
      expect(paygRefunds.done).toContain(run);
    });

    it("a paused run freed by the self-heal after a spurious error gets its charge back", async () => {
      const run = await newRun({
        status: "error",
        error: "Step did not record completion",
        completedAt: new Date(),
      });
      await paygCharge(run);
      await selfHeal(run);
      expect(await rowOf(run)).toMatchObject({
        status: "skipped",
        billable: false,
      });
      expect((await paymentOf(run)).status).toBe("refund_due");
      expect(paygRefunds.done).toContain(run);
    });

    it("a paused run that stays billable keeps its charge, whichever writer settles it", async () => {
      const paid = await newRun();
      await logStep(paid, "write-1", PAUSED_OUTPUT);
      await logStep(
        paid,
        "other-1",
        { success: true, gasUsed: "21000" },
        "web3/transfer-funds"
      );
      await paygCharge(paid);
      expect((await finalize(paid)).billable).toBe(true);
      const reconciled = await newRun({
        status: "unconfirmed",
        startedAt: new Date(Date.now() - 60 * 60 * 1000),
        gasUsedWei: "21000",
      });
      await logStep(reconciled, "write-1", PAUSED_OUTPUT);
      await paygCharge(reconciled);
      await reconcile();
      expect(await rowOf(reconciled)).toMatchObject({
        status: "skipped",
        billable: true,
      });
      for (const run of [paid, reconciled]) {
        expect((await paymentOf(run)).status).toBe("settled");
        expect(paygRefunds.done).not.toContain(run);
      }
    });

    it("a run that could not read the bundle switch keeps its charge: no credit", async () => {
      const run = await newRun();
      await logStep(run, "write-1", UNREAD_OUTPUT);
      await paygCharge(run);
      expect((await finalize(run)).billable).toBe(true);
      expect((await paymentOf(run)).status).toBe("settled");
      expect(paygRefunds.done).not.toContain(run);
    });

    it("a free paused run with no charge, and other runs' charges, are left alone", async () => {
      const other = await newRun({ status: "success" });
      await paygCharge(other);
      const run = await newRun();
      await logStep(run, "write-1", PAUSED_OUTPUT);
      expect((await finalize(run)).billable).toBe(false);
      expect(await paymentOf(run)).toBeUndefined();
      expect(paygRefunds.done).not.toContain(run);
      expect((await paymentOf(other)).status).toBe("settled");
    });
  });

  it("a free paused run does not count toward the plan's monthly executions", async () => {
    const { countMonthlyExecutions } = await import(
      "@/lib/billing/execution-limit-core"
    );
    const before = await countMonthlyExecutions(db as never, ORG_ID);
    const paused = await newRun();
    await logStep(paused, "write-1", PAUSED_OUTPUT);
    await finalize(paused);
    const waitingRun = await newRun();
    await logStep(waitingRun, "write-1", WAITING_OUTPUT);
    await finalize(waitingRun);
    expect(await countMonthlyExecutions(db as never, ORG_ID)).toBe(before + 1);
  });

  it("the SQL paused signal agrees with signalsOfStep", async () => {
    const { runOutcomeSignalSql } = await import(
      "@/lib/workflow/executor/run-outcome"
    );
    const outputs = [
      { route: "waiting", paused: true },
      { route: "waiting", paused: "true" },
      { route: "waiting" },
      { route: "bundle", paused: true },
    ];
    const run = await newRun();
    for (const [index, output] of outputs.entries()) {
      await logStep(run, `s${index}`, output);
    }
    await logStep(run, "http", outputs[0], "HTTP Request");
    const rows = await db
      .select({
        nodeType: schema.workflowExecutionLogs.nodeType,
        outputRaw: schema.workflowExecutionLogs.outputRaw,
        sql: runOutcomeSignalSql(schema.workflowExecutionLogs).paused.mapWith(
          Boolean
        ),
      })
      .from(schema.workflowExecutionLogs)
      .where(eq(schema.workflowExecutionLogs.executionId, run));
    expect(rows).toHaveLength(outputs.length + 1);
    for (const row of rows) {
      const ts = keys.signalsOfStep(row.nodeType, row.outputRaw);
      expect({ output: row.outputRaw, paused: row.sql }).toEqual({
        output: row.outputRaw,
        paused: ts.paused === true,
      });
    }
    expect(rows.filter((row) => row.sql)).toHaveLength(1);
  });

  it("the SQL switchUnread signal agrees with signalsOfStep", async () => {
    const { runOutcomeSignalSql } = await import(
      "@/lib/workflow/executor/run-outcome"
    );
    const outputs = [
      { route: "waiting", switchUnread: true },
      { route: "waiting", switchUnread: "true" },
      { route: "waiting", paused: true },
      { route: "bundle", switchUnread: true },
    ];
    const run = await newRun();
    for (const [index, output] of outputs.entries()) {
      await logStep(run, `s${index}`, output);
    }
    await logStep(run, "http", outputs[0], "HTTP Request");
    const rows = await db
      .select({
        nodeType: schema.workflowExecutionLogs.nodeType,
        outputRaw: schema.workflowExecutionLogs.outputRaw,
        sql: runOutcomeSignalSql(
          schema.workflowExecutionLogs
        ).switchUnread.mapWith(Boolean),
      })
      .from(schema.workflowExecutionLogs)
      .where(eq(schema.workflowExecutionLogs.executionId, run));
    expect(rows).toHaveLength(outputs.length + 1);
    for (const row of rows) {
      const ts = keys.signalsOfStep(row.nodeType, row.outputRaw);
      expect({ output: row.outputRaw, unread: row.sql }).toEqual({
        output: row.outputRaw,
        unread: ts.switchUnread === true,
      });
    }
    expect(rows.filter((row) => row.sql)).toHaveLength(1);
    // Finalize's aggregate over every pod's logs carries it too.
    const { loadFinishLogFacts } = await import(
      "@/lib/workflow/executor/success-log-facts"
    );
    expect((await loadFinishLogFacts(run)).signals).toMatchObject({
      waiting: true,
      paused: true,
      switchUnread: true,
    });
  });

  it("a bundle that missed beside a waiting step ends Not landed, billed", async () => {
    const run = await newRun();
    await logStep(run, "write-1", WAITING_OUTPUT);
    await logStep(run, "write-2", {
      success: true,
      route: "bundle",
      included: false,
      notIncludedReason: "not-picked",
    });
    const row = await finalize(run);
    expect(row.status).toBe("not_landed");
    expect(row.billable).toBe(true);
  });

  it("a mixed waiting run groups with a pure one into one row", async () => {
    const { groupWaitingRuns } = await import(
      "@/lib/workflow/waiting-run-groups"
    );
    const pure = await newRun();
    await logStep(pure, "write-1", WAITING_OUTPUT);
    await finalize(pure);
    const mixed = await newRun();
    await logStep(mixed, "write-1", WAITING_OUTPUT);
    await logStep(mixed, "http-1", { status: 200 }, "HTTP Request");
    await finalize(mixed);
    const rows = await Promise.all([mixed, pure].map(rowOf));
    const page = rows.map((row) => ({
      id: row.id,
      startedAt: row.startedAt,
      workflowId: row.workflowId,
      status: row.status,
      skipReason: keys.skipReasonOf(row),
    }));
    expect(page.map((run) => run.skipReason)).toEqual([
      "bundle-waiting",
      "bundle-waiting",
    ]);
    const info = await waiting.loadWaitingRunInfo(page);
    const entries = groupWaitingRuns(
      page.map((run) => ({ ...run, waiting: info.get(run.id) ?? null })),
      2
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "waiting" });
    expect(
      entries[0].kind === "waiting" && entries[0].runs.map((run) => run.id)
    ).toEqual([mixed, pure]);
  });

  it("reads each waiting run's outputs back for the runs list, one query for the page", async () => {
    const first = await newRun();
    await logStep(first, "write-1", WAITING_OUTPUT);
    await finalize(first);
    const second = await newRun();
    await logStep(second, "write-1", {
      ...WAITING_OUTPUT,
      latestBlock: 21_400_160,
    });
    await finalize(second);
    const sent = await newRun();
    await logStep(sent, "write-1", {
      success: true,
      route: "bundle",
      included: false,
      notIncludedReason: "not-checked",
    });
    await finalize(sent);

    const rows = await db
      .select()
      .from(schema.workflowExecutions)
      .where(eq(schema.workflowExecutions.workflowId, WORKFLOW_ID));
    const page = rows.map((row) => ({
      id: row.id,
      skipReason: keys.skipReasonOf(row),
    }));
    const info = await waiting.loadWaitingRunInfo(page);
    expect(info.get(first)).toEqual({
      notBefore: 1_796_126_400,
      firstAllowedBlock: 21_400_421,
      latestBlock: 21_400_159,
      sendAheadBlocks: 2,
    });
    expect(info.get(second)?.latestBlock).toBe(21_400_160);
    expect(info.has(sent)).toBe(false);
    // Only waiting runs are looked up.
    expect(
      await waiting.loadWaitingRunInfo([{ id: sent, skipReason: null }])
    ).toEqual(new Map());
  });

  it("reads each run's sponsored gas from the gas ledger, waiting or not, in one query", async () => {
    const paid = await newRun();
    await logStep(paid, "write-1", WAITING_OUTPUT);
    await finalize(paid);
    const unpaid = await newRun();
    await logStep(unpaid, "write-1", WAITING_OUTPUT);
    await finalize(unpaid);
    const ext = await import("@/lib/db/schema-extensions");
    for (const [txHash, gasCostWei] of [
      [`0x${"a1".repeat(32)}`, "3000"],
      [`0x${"a2".repeat(32)}`, "1200"],
    ]) {
      await db.insert(ext.gasCreditUsage).values({
        organizationId: ORG_ID,
        chainId: 1,
        txHash,
        executionId: paid,
        gasUsed: "21000",
        gasPriceWei: "1",
        gasCostWei,
        gasCostMicroUsd: "1",
        ethPriceUsd: "3000",
      });
    }
    // A text row that is not a whole number (or is empty, or longer than a uint256) is skipped, never a failed list.
    const unreadable = ["n/a", "", "1".repeat(79)];
    for (const [index, gasCostWei] of unreadable.entries()) {
      await db.insert(ext.gasCreditUsage).values({
        organizationId: ORG_ID,
        chainId: 1,
        txHash: `0x${String(index).repeat(2)}${"a3".repeat(31)}`,
        executionId: paid,
        gasUsed: "21000",
        gasPriceWei: "1",
        gasCostWei,
        gasCostMicroUsd: "1",
        ethPriceUsd: "3000",
      });
    }
    // Another organization's row for the same run id is not counted.
    const otherOrg = `${PREFIX}org_other`;
    await db.insert(schema.organization).values({
      id: otherOrg,
      name: "Other",
      slug: otherOrg.replaceAll("_", "-"),
      createdAt: new Date(),
    });
    await db.insert(ext.gasCreditUsage).values({
      organizationId: otherOrg,
      chainId: 1,
      txHash: `0x${"a4".repeat(32)}`,
      executionId: paid,
      gasUsed: "21000",
      gasPriceWei: "1",
      gasCostWei: "5000",
      gasCostMicroUsd: "1",
      ethPriceUsd: "3000",
    });
    const startOf = async (id: string) => {
      const [row] = await db
        .select({ startedAt: schema.workflowExecutions.startedAt })
        .from(schema.workflowExecutions)
        .where(eq(schema.workflowExecutions.id, id));
      return { id, startedAt: row.startedAt };
    };
    const gas = await waiting.loadRunGasCost(ORG_ID, [
      await startOf(paid),
      await startOf(unpaid),
    ]);
    expect(gas.get(paid)).toBe("4200");
    expect(gas.has(unpaid)).toBe(false);
    // Any run, not only a waiting one: null then means no ledger gas.
    expect(await waiting.loadRunGasCost(ORG_ID, [await startOf(paid)])).toEqual(
      new Map([[paid, "4200"]])
    );
    // A row written before the page's earliest start (less the clock slack) is outside the read range.
    const early = `0x${"a5".repeat(32)}`;
    await db.insert(ext.gasCreditUsage).values({
      organizationId: ORG_ID,
      chainId: 1,
      txHash: early,
      executionId: paid,
      gasUsed: "21000",
      gasPriceWei: "1",
      gasCostWei: "7",
      gasCostMicroUsd: "1",
      ethPriceUsd: "3000",
      createdAt: new Date((await startOf(paid)).startedAt.getTime() - 120_000),
    });
    expect(await waiting.loadRunGasCost(ORG_ID, [await startOf(paid)])).toEqual(
      new Map([[paid, "4200"]])
    );
    await db
      .delete(ext.gasCreditUsage)
      .where(eq(ext.gasCreditUsage.txHash, early));
    // Only this list reads such a row safely; the other tests use the org's ledger too.
    await db
      .delete(ext.gasCreditUsage)
      .where(
        and(
          eq(ext.gasCreditUsage.organizationId, ORG_ID),
          inArray(ext.gasCreditUsage.gasCostWei, unreadable)
        )
      );
  });

  it("both run lists load when a skipped run's output holds a refusals that is not a whole number", async () => {
    const odd = await Promise.all(
      ["many", 1.5, -2, "12", { n: 1 }, 12_345_678_901].map((refusals) =>
        newRun({ status: "skipped", output: { refusals } })
      )
    );
    const counted = await newRun({
      status: "skipped",
      output: { refusals: 7 },
    });
    // Not skipped: its output is never read for refusals.
    const done = await newRun({ status: "success", output: { refusals: "x" } });

    const { getUnifiedRuns } = await import("@/lib/analytics/queries");
    const { runs } = await getUnifiedRuns(ORG_ID, "7d", { limit: 100 });
    const analytics = new Map(runs.map((run) => [run.id, run.refusals]));
    for (const id of [...odd, done]) {
      expect(analytics.get(id)).toBeNull();
    }
    expect(analytics.get(counted)).toBe(7);

    const { GET } = await import(
      "@/app/api/workflows/[workflowId]/executions/route"
    );
    const response = await GET(
      new Request(
        `http://localhost/api/workflows/${WORKFLOW_ID}/executions?view=summary&limit=100`
      ),
      { params: Promise.resolve({ workflowId: WORKFLOW_ID }) }
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      executions: { id: string; refusals: number | null }[];
    };
    const listed = new Map(
      body.executions.map((run) => [run.id, run.refusals])
    );
    for (const id of [...odd, done]) {
      expect(listed.get(id)).toBeNull();
    }
    expect(listed.get(counted)).toBe(7);
  });

  describe("a public copy not mined by the window's end", () => {
    const PUBLIC_HASH = `0x${"c1".repeat(32)}`;
    const PENDING_OUTPUT = {
      success: true,
      route: "bundle-and-public",
      included: false,
      pending: true,
      transactionHash: PUBLIC_HASH,
      chainId: 1,
    };
    const reconcile = async (): Promise<void> => {
      const { reconcileUnconfirmedExecutions } = await import(
        "@/lib/execute/reconcile-executions"
      );
      await reconcileUnconfirmedExecutions(new Date(), 500, 30_000);
    };
    // The finalizer reads the copy's receipt as missing: the run stays open.
    const pendingRun = async (): Promise<string> => {
      receipts.status[PUBLIC_HASH] = "not_found";
      const run = await newRun({
        startedAt: new Date(Date.now() - 60 * 60 * 1000),
      });
      await logStep(run, "write-1", PENDING_OUTPUT);
      expect((await finalize(run)).status).toBe("unconfirmed");
      return run;
    };

    it("ends unconfirmed, then Success once the reconciler finds it mined", async () => {
      const run = await pendingRun();
      receipts.status[PUBLIC_HASH] = "success";
      await reconcile();
      expect(await rowOf(run)).toMatchObject({
        status: "success",
        error: null,
      });
    });

    it("ends unconfirmed, then Error when the copy was mined and reverted", async () => {
      const run = await pendingRun();
      receipts.status[PUBLIC_HASH] = "reverted";
      await reconcile();
      const row = await rowOf(run);
      expect(row.status).toBe("error");
      expect(row.error).toContain("reverted on-chain");
    });

    it("verifies the hash the run's bundle row was confirmed with when its own is not found", async () => {
      const run = await pendingRun();
      const minedHash = `0x${"c2".repeat(32)}`;
      const ext = await import("@/lib/db/schema-extensions");
      await db.insert(ext.pendingTransactions).values({
        walletAddress: PUBLIC_WALLET,
        chainId: 1,
        nonce: 3,
        txHash: minedHash,
        executionId: run,
        status: "confirmed",
        lastTargetBlock: 100,
        bundleRuns: [
          {
            executionId: run,
            hashes: [PUBLIC_HASH, minedHash],
            signedAt: Date.now(),
          },
        ],
      });
      receipts.status[minedHash] = "success";
      await reconcile();
      const row = await rowOf(run);
      expect(row.status).toBe("success");
      expect(row.transactionHashes?.map((entry) => entry.hash)).toEqual([
        minedHash,
      ]);
    });

    describe("a loop-back step: pass 1's copy pending, pass 2 missed", () => {
      const MISSED_OUTPUT = {
        success: true,
        route: "bundle",
        included: false,
        notIncludedReason: "not-picked",
      };
      const loopRun = async (): Promise<string> => {
        receipts.status[PUBLIC_HASH] = "not_found";
        const run = await newRun({
          startedAt: new Date(Date.now() - 60 * 60 * 1000),
        });
        await logStep(run, "write-1", PENDING_OUTPUT);
        await logStep(run, "write-1", MISSED_OUTPUT);
        expect((await finalize(run)).status).toBe("unconfirmed");
        return run;
      };
      // Each row's shown outcome in log order, passes from all the run's rows.
      const labelsOf = async (run: string) => {
        const execution = await rowOf(run);
        const rows = await db
          .select()
          .from(schema.workflowExecutionLogs)
          .where(eq(schema.workflowExecutionLogs.executionId, run))
          .orderBy(asc(schema.workflowExecutionLogs.startedAt));
        const passesOf = keys.stepPassesOf(rows);
        return rows.map((row) =>
          keys.stepOutcomeOf(
            {
              nodeId: row.nodeId,
              nodeType: row.nodeType,
              status: row.status,
              output: row.outputRaw,
              iterationIndex: row.iterationIndex,
              passes: passesOf(row),
            },
            execution
          )
        );
      };

      it("pass 1's copy mined later: Not landed, pass 1 Landed late, pass 2 stays Not included", async () => {
        const run = await loopRun();
        receipts.status[PUBLIC_HASH] = "success";
        await reconcile();
        expect((await rowOf(run)).status).toBe("not_landed");
        expect(await labelsOf(run)).toEqual(["landed-late", "not-included"]);
      });

      it("pass 1's copy swapped for its mined sibling, which reverted: Error, pass 1 Reverted late by signedAs, pass 2 Not included", async () => {
        const run = await loopRun();
        const minedHash = `0x${"cb".repeat(32)}`;
        const ext = await import("@/lib/db/schema-extensions");
        await db.insert(ext.pendingTransactions).values({
          walletAddress: PUBLIC_WALLET,
          chainId: 1,
          nonce: 900,
          txHash: minedHash,
          executionId: run,
          status: "confirmed",
          lastTargetBlock: 100,
          bundleRuns: [
            {
              executionId: run,
              hashes: [PUBLIC_HASH, minedHash],
              signedAt: Date.now(),
              node: { id: "write-1", name: "write-1", loopPass: 1 },
            },
          ],
        });
        receipts.status[minedHash] = "reverted";
        await reconcile();
        const row = await rowOf(run);
        expect(row.status).toBe("error");
        expect(row.transactionHashes).toEqual([
          expect.objectContaining({
            hash: minedHash,
            signedAs: PUBLIC_HASH,
            receiptStatus: "reverted",
          }),
        ]);
        expect(await labelsOf(run)).toEqual([
          "landed-late-reverted",
          "not-included",
        ]);
      });
    });

    /** The copy's row as the sweep or a session ended it; older than a day, so the late sweep leaves it alone. */
    async function endedCopyRow(
      executionId: string,
      status: "dropped" | "replaced" | "pending",
      nonce: number,
      copy: { accepted?: boolean } = {},
      hash = PUBLIC_HASH
    ): Promise<void> {
      const ext = await import("@/lib/db/schema-extensions");
      await db.insert(ext.pendingTransactions).values({
        walletAddress: PUBLIC_WALLET,
        chainId: 1,
        nonce,
        txHash: hash,
        executionId,
        status,
        lastTargetBlock: 100,
        submittedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
        bundleRuns: [
          {
            executionId,
            hashes: [hash],
            signedAt: Date.now(),
            public: {
              hash,
              kind: "with-bundle",
              at: Date.now(),
              ...copy,
            },
          },
        ],
      });
    }

    it.each([
      ["dropped", "public-copy-dropped"],
      ["replaced", "public-copy-replaced"],
    ] as const)(
      "ends Not landed when its only unread hash is its own %s public copy, the other hash kept with its receipt",
      async (status, end) => {
        const run = await pendingRun();
        const other = `0x${"c4".repeat(32)}`;
        const [listed] = (await rowOf(run)).transactionHashes ?? [];
        await db
          .update(schema.workflowExecutions)
          .set({
            transactionHashes: [
              listed,
              { ...listed, hash: other, nodeId: "write-2", verified: false },
            ],
          })
          .where(eq(schema.workflowExecutions.id, run));
        await endedCopyRow(run, status, 10 + seq);
        await reconcile();
        const row = await rowOf(run);
        expect(row).toMatchObject({
          status: "not_landed",
          error: keys.publicCopyNotLandedReason(end),
        });
        expect(row.transactionHashes).toEqual([
          expect.objectContaining({
            hash: other,
            verified: true,
            receiptStatus: "success",
          }),
        ]);
      }
    );

    it("stays open when the ended copy row is another run's, a copy that never went out, or still pending", async () => {
      const run = await pendingRun();
      const other = await newRun();
      await endedCopyRow(other, "dropped", 30 + seq);
      await endedCopyRow(run, "dropped", 31 + seq, { accepted: false });
      await endedCopyRow(run, "pending", 32 + seq);
      // Pending under another run but still holding the copy's hash, or under this run with a new hash not mined yet.
      await endedCopyRow(run, "pending", 33 + seq);
      await setCopyRow(33 + seq, { executionId: other });
      await endedCopyRow(run, "pending", 34 + seq);
      await setCopyRow(34 + seq, { txHash: `0x${"c6".repeat(32)}` });
      await reconcile();
      expect((await rowOf(run)).status).toBe("unconfirmed");
    });

    it("ends Not landed (replaced) when the run's own re-send at the copy's nonce was mined with a hash the copy never signed", async () => {
      const run = await pendingRun();
      const nonce = 35 + seq;
      await endedCopyRow(run, "pending", nonce);
      await setCopyRow(nonce, {
        status: "confirmed",
        txHash: `0x${"c9".repeat(32)}`,
      });
      await reconcile();
      expect(await rowOf(run)).toMatchObject({
        status: "not_landed",
        error: keys.publicCopyNotLandedReason("public-copy-replaced"),
      });
    });

    /** Change the copy row at this nonce. */
    async function setCopyRow(
      nonce: number,
      fields: Partial<
        typeof import("@/lib/db/schema-extensions").pendingTransactions.$inferInsert
      >
    ): Promise<void> {
      const ext = await import("@/lib/db/schema-extensions");
      await db
        .update(ext.pendingTransactions)
        .set(fields)
        .where(
          and(
            eq(ext.pendingTransactions.walletAddress, PUBLIC_WALLET),
            eq(ext.pendingTransactions.nonce, nonce)
          )
        );
    }

    it.each([
      ["pending", "public-copy-dropped"],
      ["confirmed", "public-copy-replaced"],
    ] as const)(
      "ends Not landed when another run's send reused the dropped copy's nonce (now %s)",
      async (status, end) => {
        const run = await pendingRun();
        const other = await newRun();
        const nonce = 40 + seq;
        await endedCopyRow(run, "dropped", nonce);
        const ext = await import("@/lib/db/schema-extensions");
        const [row] = await db
          .select()
          .from(ext.pendingTransactions)
          .where(
            and(
              eq(ext.pendingTransactions.walletAddress, PUBLIC_WALLET),
              eq(ext.pendingTransactions.nonce, nonce)
            )
          );
        // As the nonce manager's upsert merges a reuse send: new hash and run, the old entry kept.
        const reused = `0x${"c5".repeat(32)}`;
        await setCopyRow(nonce, {
          status,
          txHash: reused,
          executionId: other,
          bundleRuns: [
            ...row.bundleRuns,
            { executionId: other, hashes: [reused], signedAt: Date.now() },
          ],
        });
        await reconcile();
        expect(await rowOf(run)).toMatchObject({
          status: "not_landed",
          error: keys.publicCopyNotLandedReason(end),
        });
      }
    );

    it("a run held open by its own failure never ends Not landed by its copy: it stays open, then fails with its own error", async () => {
      const run = await pendingRun();
      await db
        .update(schema.workflowExecutions)
        .set({ errorType: "user", error: "Step Pay failed: boom" })
        .where(eq(schema.workflowExecutions.id, run));
      await endedCopyRow(run, "dropped", 50 + seq);
      await reconcile();
      expect(await rowOf(run)).toMatchObject({
        status: "unconfirmed",
        error: "Step Pay failed: boom",
      });
      // Past the day, it settles with the failure it had.
      await db
        .update(schema.workflowExecutions)
        .set({ startedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) })
        .where(eq(schema.workflowExecutions.id, run));
      await reconcile();
      expect(await rowOf(run)).toMatchObject({
        status: "error",
        error: "Step Pay failed: boom",
      });
    });

    it("an ended copy of a run started over a day ago is not read: the run fails as never mined", async () => {
      const run = await pendingRun();
      await db
        .update(schema.workflowExecutions)
        .set({ startedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) })
        .where(eq(schema.workflowExecutions.id, run));
      await endedCopyRow(run, "dropped", 60 + seq);
      await reconcile();
      const row = await rowOf(run);
      expect(row.status).toBe("error");
      expect(row.error).toContain(keys.NEVER_MINED_RUN_ERROR);
    });

    it("a copy whose receipt read timed out stays open, even with its row dropped beside another dropped copy", async () => {
      const run = await pendingRun();
      // A second Bundle and public step's copy, not found and dropped too.
      const second = `0x${"c8".repeat(32)}`;
      const [listed] = (await rowOf(run)).transactionHashes ?? [];
      await db
        .update(schema.workflowExecutions)
        .set({
          transactionHashes: [
            listed,
            { ...listed, hash: second, nodeId: "write-2" },
          ],
        })
        .where(eq(schema.workflowExecutions.id, run));
      receipts.status[second] = "not_found";
      await endedCopyRow(run, "dropped", 70 + seq, {}, second);
      receipts.status[PUBLIC_HASH] = "timeout";
      await endedCopyRow(run, "dropped", 71 + seq);
      try {
        await reconcile();
      } finally {
        receipts.status[PUBLIC_HASH] = "not_found";
      }
      expect((await rowOf(run)).status).toBe("unconfirmed");
    });

    it("writes nothing when the copy's row is confirmed between the reconciler's read and its write", async () => {
      const run = await pendingRun();
      const nonce = 80 + seq;
      await endedCopyRow(run, "dropped", nonce);
      const ext = await import("@/lib/db/schema-extensions");
      // The entry also signed a bundle hash; the row is confirmed with it, upper-cased.
      const bundleHash = `0x${"ca".repeat(32)}`;
      const [copy] = await db
        .select()
        .from(ext.pendingTransactions)
        .where(
          and(
            eq(ext.pendingTransactions.walletAddress, PUBLIC_WALLET),
            eq(ext.pendingTransactions.nonce, nonce)
          )
        );
      await setCopyRow(nonce, {
        bundleRuns: copy.bundleRuns.map((entry) => ({
          ...entry,
          hashes: [...entry.hashes, bundleHash],
        })),
      });
      // The read sees the dropped row; the sweep confirms the copy mined before the write.
      const realSelect = db.select.bind(db);
      let raced = false;
      const select = vi.spyOn(db, "select").mockImplementation(((
        fields: never
      ) => {
        const query = realSelect(fields);
        if (raced) {
          return query;
        }
        return {
          from: (table: never) => {
            const built = query.from(table);
            if (table !== ext.pendingTransactions) {
              return built;
            }
            return {
              where: async (condition: never) => {
                const rows = (await built.where(condition)) as {
                  status?: string | null;
                  bundleRuns?: { executionId: string }[];
                }[];
                // Only this run's read: earlier tests' runs are reconciled too.
                const ours = rows.some(
                  (r) =>
                    r.status === "dropped" &&
                    r.bundleRuns?.some((entry) => entry.executionId === run)
                );
                if (!raced && ours) {
                  raced = true;
                  await setCopyRow(nonce, {
                    status: "confirmed",
                    txHash: `0x${"CA".repeat(32)}`,
                  });
                }
                return rows;
              },
            };
          },
        };
      }) as never);
      try {
        await reconcile();
      } finally {
        select.mockRestore();
      }
      expect(raced).toBe(true);
      expect((await rowOf(run)).status).toBe("unconfirmed");
    });

    it("ends Not landed though another nonce's row is confirmed with the copy's hash: the guard reads only the copy's row", async () => {
      const run = await pendingRun();
      const other = await newRun();
      const elsewhere = 90 + seq;
      const ext = await import("@/lib/db/schema-extensions");
      await db.insert(ext.pendingTransactions).values({
        walletAddress: PUBLIC_WALLET,
        chainId: 1,
        nonce: elsewhere,
        txHash: PUBLIC_HASH,
        executionId: other,
        status: "confirmed",
      });
      try {
        await endedCopyRow(run, "dropped", elsewhere + 1);
        await reconcile();
      } finally {
        // Not left for later tests' reads of the copy's hash.
        await setCopyRow(elsewhere, { txHash: `0x${"c7".repeat(32)}` });
      }
      expect(await rowOf(run)).toMatchObject({
        status: "not_landed",
        error: keys.publicCopyNotLandedReason("public-copy-dropped"),
      });
    });

    it("does not swap to a confirmed row of another run, or a hash the run never signed", async () => {
      const { minedBundleHashFor } = await import(
        "@/lib/web3/bundles/bundle-history"
      );
      const other = await newRun();
      const ext = await import("@/lib/db/schema-extensions");
      const elsewhere = `0x${"c3".repeat(32)}`;
      await db.insert(ext.pendingTransactions).values({
        walletAddress: PUBLIC_WALLET,
        chainId: 1,
        nonce: 4,
        txHash: elsewhere,
        executionId: other,
        status: "confirmed",
        lastTargetBlock: 100,
        bundleRuns: [
          { executionId: other, hashes: [PUBLIC_HASH], signedAt: Date.now() },
        ],
      });
      expect(await minedBundleHashFor("no-such-run", 1, PUBLIC_HASH)).toBe(
        undefined
      );
      // The row's hash is not among that run's signed hashes.
      expect(await minedBundleHashFor(other, 1, PUBLIC_HASH)).toBe(undefined);
    });
  });
});
