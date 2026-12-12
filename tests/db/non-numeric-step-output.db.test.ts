/**
 * Step output is user data, but some queries read numbers from it.
 * This seeds non-numeric values next to valid ones and checks that every
 * gas reader returns, with the valid values intact.
 */

import "dotenv/config";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { StepLog, UnifiedRun } from "../../lib/analytics/types";
import {
  organization,
  users,
  workflowExecutionLogs,
  workflowExecutions,
  workflows,
} from "../../lib/db/schema";

// vitest runs in Node, not an SSR context.
vi.mock("server-only", () => ({}));
// tests/setup.ts stubs @/lib/db; these queries must run on Postgres.
vi.unmock("@/lib/db");
// Spied so a test can tell an empty result from a query error that was caught.
vi.mock("@/lib/logging", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logging")>();
  return { ...actual, logSystemError: vi.fn(actual.logSystemError) };
});

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";

const PREFIX = "test_nonnum_out_";
const ORG_ID = `${PREFIX}org`;
const USER_ID = `${PREFIX}user`;
const RUNS_WF = `${PREFIX}wf_runs`;

/** Past the 78-digit cap (uint256), and past what numeric can hold. */
const DIGITS_78 = "1".repeat(78);
const DIGITS_79 = "1".repeat(79);
const DIGITS_131073 = "1".repeat(131_073);

/** What a step's own output may hold where KeeperHub writes a number. */
const BAD_VALUES: unknown[] = [
  "",
  "x",
  1.5,
  -2,
  { a: 1 },
  "1.5",
  // Not decimal integers, though a looser parse would read them as numbers.
  "0x5208",
  " 21000 ",
  "1e3",
  "1_000",
  DIGITS_79,
  DIGITS_131073,
];
/** A valid 12-digit gas value. */
const TWELVE_DIGITS = 123_456_789_012;

const VALID_RUN = `${PREFIX}exec_valid`;
const BIG_RUN = `${PREFIX}exec_big`;
const MIXED_RUN = `${PREFIX}exec_mixed`;
const ALL_BAD_RUN = `${PREFIX}exec_all_bad`;
const ENCODED_RUN = `${PREFIX}exec_encoded`;
const ENCODED_VALID_RUN = `${PREFIX}exec_encoded_valid`;
const TRIGGER_RUN = `${PREFIX}exec_trigger`;
const STEP_RUN = `${PREFIX}exec_step_write`;
const BACKFILL_RUN = `${PREFIX}exec_backfill`;
const ORACLE_RUN = `${PREFIX}exec_oracle`;
const badRunId = (i: number): string => `${PREFIX}exec_bad_${i}`;

const STEP_HUGE_LOG = `${PREFIX}log_step_write_huge`;
const STEP_VALID_LOG = `${PREFIX}log_step_write_valid`;
// Log ids are the backfill's keyset cursor: these two sort after every other fixture row.
const BACKFILL_CURSOR = `${PREFIX}log_zz_`;
const BACKFILL_VALID_LOG = `${BACKFILL_CURSOR}a_valid`;
const BACKFILL_BAD_LOG = `${BACKFILL_CURSOR}b_bad`;

/** One table through both the JS column writer and the SQL read. */
const ORACLE_VALUES: unknown[] = [
  "",
  "x",
  1.5,
  "1.5",
  -2,
  "1e3",
  "0x5208",
  " 21000 ",
  "21000\n",
  "007",
  true,
  {},
  21_000,
  "123456789012",
  DIGITS_78,
  DIGITS_79,
  1e21,
];

describe.skipIf(SKIP)("non-numeric step output in run queries", () => {
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  let getUnifiedRuns: (
    organizationId: string,
    range: "7d",
    options?: { limit?: number }
  ) => Promise<{ runs: UnifiedRun[] }>;
  let getStepLogs: (
    executionId: string,
    organizationId: string
  ) => Promise<StepLog[]>;

  const now = new Date();

  async function cleanup(): Promise<void> {
    const pattern = `${PREFIX}%`;
    await queryClient`DELETE FROM workflow_execution_logs WHERE execution_id LIKE ${pattern}`;
    // Finalizing a run queues a failure-alert check.
    await queryClient`DELETE FROM alert_queue WHERE workflow_id LIKE ${pattern}`;
    await queryClient`DELETE FROM workflow_executions WHERE workflow_id LIKE ${pattern}`;
    await queryClient`DELETE FROM workflows WHERE id LIKE ${pattern}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${pattern}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${pattern}`;
  }

  function workflow(id: string) {
    return {
      id,
      name: id,
      userId: USER_ID,
      organizationId: ORG_ID,
      enabled: true,
      nodes: [],
      edges: [],
    };
  }

  function gasStep(
    executionId: string,
    suffix: string,
    output: unknown
  ): typeof workflowExecutionLogs.$inferInsert {
    return {
      id: `${PREFIX}log_${executionId.slice(PREFIX.length)}_${suffix}`,
      executionId,
      nodeId: `step-${suffix}`,
      nodeName: "Step",
      nodeType: "code",
      status: "success",
      input: {},
      output,
      startedAt: now,
      // Unset like a row written before the gas_used_wei column existed (or one the writer nulled), so the JSONB is read.
      gasUsedWei: null,
    };
  }

  async function logColumns(
    id: string
  ): Promise<{ status: string; gas: string | null; network: string | null }> {
    const [row] = await db
      .select({
        status: workflowExecutionLogs.status,
        gas: sql<string | null>`${workflowExecutionLogs.gasUsedWei}::text`,
        network: workflowExecutionLogs.network,
      })
      .from(workflowExecutionLogs)
      .where(eq(workflowExecutionLogs.id, id));
    if (!row) {
      throw new Error(`seeded log ${id} missing`);
    }
    return row;
  }

  beforeAll(async () => {
    queryClient = postgres(DATABASE_URL);
    db = drizzle(queryClient);
    await cleanup();

    await db.insert(organization).values({
      id: ORG_ID,
      name: "non-numeric output org",
      slug: ORG_ID,
      createdAt: now,
    });
    await db.insert(users).values({
      id: USER_ID,
      email: `${USER_ID}@keeperhub.test`,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(workflows).values([workflow(RUNS_WF)]);

    // Analytics: one run per bad value, next to runs with valid gas.
    const run = (
      id: string,
      status: "success" | "running" = "success"
    ): typeof workflowExecutions.$inferInsert => ({
      id,
      workflowId: RUNS_WF,
      userId: USER_ID,
      status,
      startedAt: now,
      completedAt: status === "success" ? now : null,
      totalSteps: "1",
      completedSteps: "1",
    });
    await db.insert(workflowExecutions).values([
      run(VALID_RUN),
      run(BIG_RUN),
      // Finalized by tests below, which resolve their run-total gas.
      run(MIXED_RUN, "running"),
      run(ALL_BAD_RUN, "running"),
      run(ENCODED_RUN),
      run(ENCODED_VALID_RUN),
      run(TRIGGER_RUN),
      run(STEP_RUN, "running"),
      run(BACKFILL_RUN),
      run(ORACLE_RUN),
      ...BAD_VALUES.map((_, i) => run(badRunId(i))),
    ]);
    await db.insert(workflowExecutionLogs).values([
      gasStep(VALID_RUN, "a", { gasUsed: "21000" }),
      gasStep(BIG_RUN, "a", { gasUsed: TWELVE_DIGITS }),
      gasStep(MIXED_RUN, "a", { gasUsed: "31000" }),
      gasStep(MIXED_RUN, "b", { gasUsed: "x", triggerGasUsed: "" }),
      gasStep(MIXED_RUN, "c", { gasUsed: DIGITS_131073 }),
      gasStep(ALL_BAD_RUN, "a", { gasUsed: "x" }),
      gasStep(ALL_BAD_RUN, "b", { gasUsed: "1.5" }),
      // A bad gasUsed falls through to the trigger's own fee.
      gasStep(TRIGGER_RUN, "a", { gasUsed: "x", triggerGasUsed: "77000" }),
      ...BAD_VALUES.map((value, i) =>
        gasStep(badRunId(i), "a", { gasUsed: value, triggerGasUsed: value })
      ),
      ...ORACLE_VALUES.map((value, i) =>
        gasStep(ORACLE_RUN, String(i).padStart(2, "0"), { gasUsed: value })
      ),
      {
        id: STEP_HUGE_LOG,
        executionId: STEP_RUN,
        nodeId: "step-huge",
        nodeName: "Step",
        nodeType: "code",
        status: "running",
        input: {},
        startedAt: now,
      },
      {
        id: STEP_VALID_LOG,
        executionId: STEP_RUN,
        nodeId: "step-valid",
        nodeName: "Step",
        nodeType: "code",
        status: "running",
        input: {},
        startedAt: now,
      },
      // Both need a backfill (network unset); only the valid one has gas.
      {
        ...gasStep(BACKFILL_RUN, "a", { gasUsed: "41000" }),
        id: BACKFILL_VALID_LOG,
        input: { network: "base" },
      },
      {
        ...gasStep(BACKFILL_RUN, "b", { gasUsed: "x" }),
        id: BACKFILL_BAD_LOG,
        input: { network: "base" },
      },
    ]);
    // The double-encoded shape (a JSON string holding the object).
    for (const [executionId, gasUsed] of [
      [ENCODED_RUN, ""],
      [ENCODED_VALID_RUN, "21000"],
    ]) {
      await queryClient`INSERT INTO workflow_execution_logs
        (id, execution_id, node_id, node_name, node_type, status, input, output, started_at)
        VALUES (${`${executionId}_log`}, ${executionId}, 'step-a', 'Step', 'code', 'success',
          '{}'::jsonb, to_jsonb(${JSON.stringify({ gasUsed })}::text), ${now.toISOString()})`;
    }

    ({ getUnifiedRuns, getStepLogs } = await import("@/lib/analytics/queries"));
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("lists a run's wallets once it signed, and none before", async () => {
    await queryClient`UPDATE workflow_executions SET
      wallet_id = 'w-own', wallet_address = '0xabcdef0123456789abcdef0123456789abcdef01',
      fallback_wallet_id = 'w-back', fallback_wallet_address = '0x2222222222222222222222222222222222222222',
      wallet_fallback_chain_ids = '{8453}' WHERE id = ${VALID_RUN}`;
    try {
      const { runs } = await getUnifiedRuns(ORG_ID, "7d", { limit: 100 });
      expect(runs.find((r) => r.id === VALID_RUN)?.wallet).toEqual({
        walletId: "w-own",
        address: "0xabCDeF0123456789AbcdEf0123456789aBCDEF01",
        fallbackWalletId: "w-back",
        fallbackAddress: "0x2222222222222222222222222222222222222222",
        fallbackChainIds: [8453],
      });
      expect(runs.find((r) => r.id === BIG_RUN)?.wallet).toBeNull();
    } finally {
      await queryClient`UPDATE workflow_executions SET wallet_id = NULL, wallet_address = NULL,
        fallback_wallet_id = NULL, fallback_wallet_address = NULL, wallet_fallback_chain_ids = NULL
        WHERE id = ${VALID_RUN}`;
    }
  });

  it("lists the org's runs, valid gas intact and a bad gasUsed read as no gas", async () => {
    const { runs } = await getUnifiedRuns(ORG_ID, "7d", { limit: 100 });
    const gasOf = (id: string): string | null | undefined =>
      runs.find((r) => r.id === id)?.gasUsedWei;

    expect(gasOf(VALID_RUN)).toBe("21000");
    expect(gasOf(BIG_RUN)).toBe(String(TWELVE_DIGITS));
    expect(gasOf(MIXED_RUN)).toBe("31000");
    expect(gasOf(ENCODED_RUN)).toBeNull();
    expect(gasOf(ENCODED_VALID_RUN)).toBe("21000");
    for (const [i] of BAD_VALUES.entries()) {
      expect(runs.some((r) => r.id === badRunId(i))).toBe(true);
      expect(gasOf(badRunId(i))).toBeNull();
    }
  });

  it("lists a run's steps, a bad gasUsed or triggerGasUsed read as no gas", async () => {
    const mixed = await getStepLogs(MIXED_RUN, ORG_ID);
    expect(mixed.map((s) => s.gasCostWei ?? "none").sort()).toEqual([
      "31000",
      "none",
      "none",
    ]);
    const trigger = await getStepLogs(TRIGGER_RUN, ORG_ID);
    expect(trigger.map((s) => s.gasCostWei)).toEqual(["77000"]);
    for (const [i] of BAD_VALUES.entries()) {
      const steps = await getStepLogs(badRunId(i), ORG_ID);
      expect(steps).toHaveLength(1);
      expect(steps[0]?.gasCostWei).toBeNull();
    }
  });

  it("writes the run-total gas at finalize from the valid steps only", async () => {
    const { logWorkflowCompleteDb } = await import(
      "@/lib/workflow/executor/logging"
    );
    await logWorkflowCompleteDb({
      executionId: MIXED_RUN,
      status: "success",
      startTime: now.getTime(),
    });
    const [row] = await db
      .select({
        status: workflowExecutions.status,
        gas: sql<string | null>`${workflowExecutions.gasUsedWei}::text`,
      })
      .from(workflowExecutions)
      .where(eq(workflowExecutions.id, MIXED_RUN));
    expect(row).toEqual({ status: "success", gas: "31000" });
  });

  it("leaves the run-total gas empty, not 0, when no step has valid gas", async () => {
    const { logWorkflowCompleteDb } = await import(
      "@/lib/workflow/executor/logging"
    );
    const { logSystemError } = await import("@/lib/logging");
    vi.mocked(logSystemError).mockClear();
    await logWorkflowCompleteDb({
      executionId: ALL_BAD_RUN,
      status: "success",
      startTime: now.getTime(),
    });
    const [row] = await db
      .select({
        status: workflowExecutions.status,
        gas: sql<string | null>`${workflowExecutions.gasUsedWei}::text`,
      })
      .from(workflowExecutions)
      .where(eq(workflowExecutions.id, ALL_BAD_RUN));
    expect(row).toEqual({ status: "success", gas: null });
    const logged = vi.mocked(logSystemError).mock.calls.map((call) => call[1]);
    expect(logged).not.toContain(
      "[Workflow Logging] Failed to resolve gas total at finalize"
    );
  });

  it("completes a step whose gasUsed is too long for numeric, leaving its gas column empty", async () => {
    const { logStepCompleteDb } = await import(
      "@/lib/workflow/executor/logging"
    );
    for (const [logId, gasUsed] of [
      [STEP_HUGE_LOG, DIGITS_131073],
      [STEP_VALID_LOG, "21000"],
    ]) {
      await logStepCompleteDb({
        logId,
        startTime: now.getTime(),
        status: "success",
        output: { gasUsed },
        outputRaw: { gasUsed },
        executionId: STEP_RUN,
      });
    }
    expect(await logColumns(STEP_HUGE_LOG)).toMatchObject({
      status: "success",
      gas: null,
    });
    expect(await logColumns(STEP_VALID_LOG)).toMatchObject({
      status: "success",
      gas: "21000",
    });
  });

  it("saves a signing step's wallet, and keeps it when a later write has none", async () => {
    const { logStepCompleteDb } = await import(
      "@/lib/workflow/executor/logging"
    );
    const signingWallet = {
      walletId: "w-back",
      address: "0x2222222222222222222222222222222222222222",
      source: "fallback" as const,
    };
    for (const wallet of [signingWallet, null]) {
      await logStepCompleteDb({
        logId: STEP_VALID_LOG,
        startTime: now.getTime(),
        status: "success",
        output: { gasUsed: "21000" },
        outputRaw: { gasUsed: "21000" },
        executionId: STEP_RUN,
        signingWallet: wallet,
      });
    }
    const [row] = await db
      .select({ signingWallet: workflowExecutionLogs.signingWallet })
      .from(workflowExecutionLogs)
      .where(eq(workflowExecutionLogs.id, STEP_VALID_LOG));
    expect(row?.signingWallet).toEqual(signingWallet);
    const steps = await getStepLogs(STEP_RUN, ORG_ID);
    expect(
      steps.find((step) => step.id === STEP_VALID_LOG)?.signingWallet
    ).toEqual(signingWallet);
  });

  it("backfills a batch holding a bad gasUsed: the bad row's gas stays empty, the valid one fills", async () => {
    const { applyBatch } = await import(
      "@/scripts/lib/exec-log-network-gas-backfill"
    );
    expect(await applyBatch(BACKFILL_CURSOR, 2)).toBe(2);
    expect(await logColumns(BACKFILL_VALID_LOG)).toMatchObject({
      gas: "41000",
      network: "base",
    });
    expect(await logColumns(BACKFILL_BAD_LOG)).toMatchObject({
      gas: null,
      network: "base",
    });
  });

  it("reads gas the same way in the JS column writer and the SQL fallback", async () => {
    const { extractLogGasUsedWei, logOutputWei } = await import(
      "@/lib/db/execution-log-fields"
    );
    const rows = await db
      .select({
        id: workflowExecutionLogs.id,
        wei: sql<string | null>`(${logOutputWei("gasUsed")})::text`,
      })
      .from(workflowExecutionLogs)
      .where(eq(workflowExecutionLogs.executionId, ORACLE_RUN))
      .orderBy(workflowExecutionLogs.id);
    expect(rows).toHaveLength(ORACLE_VALUES.length);

    const outcomes = ORACLE_VALUES.map((value, i) => {
      const js = extractLogGasUsedWei({ gasUsed: value });
      // Written to the numeric column, "007" reads back as 7.
      return {
        value,
        js: js === null ? null : BigInt(js).toString(),
        sql: rows[i]?.wei ?? null,
      };
    });
    // 1e21 diverges: JS reads "1e+21" (null), jsonb reads its digits.
    const diverging = outcomes.filter((o) => o.js !== o.sql);
    expect(diverging).toEqual([
      { value: 1e21, js: null, sql: "1000000000000000000000" },
    ]);
    expect(
      Object.fromEntries(
        outcomes
          .filter((o) => o.js !== null)
          .map((o) => [String(o.value), o.js])
      )
    ).toEqual({
      "007": "7",
      "21000": "21000",
      "123456789012": "123456789012",
      [DIGITS_78]: DIGITS_78,
    });
  });
});
