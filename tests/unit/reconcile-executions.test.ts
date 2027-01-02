/**
 * reconcileUnconfirmedExecutions runs from the execution-reconciler CronJob
 * and is the only path that settles `unconfirmed` rows. These tests drive it
 * against a recording stand-in for the drizzle builder and a mocked receipt
 * lookup, and render the captured fragments through PgDialect so the ordering
 * and the status guard are asserted on the SQL that would run.
 */

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { directExecutions, workflowExecutions } from "@/lib/db/schema";
import type { ReceiptVerificationResult } from "@/lib/web3/verify-receipt";

vi.mock("server-only", () => ({}));

const {
  mockVerify,
  mockRecordFinished,
  mockRecordError,
  mockLogInfo,
  mockLogWarn,
  mockLogSystemWarn,
  mockOrgFromExecution,
  mockLoadSignals,
  mockLoadHashes,
  mockRecordSkipped,
  mockSweepLateBundles,
  mockMinedBundleHashFor,
  mockSweepTraces,
  mockSweepRuns,
} = vi.hoisted(() => ({
  mockMinedBundleHashFor: vi.fn(),
  mockSweepTraces: vi.fn(async (..._args: unknown[]) => undefined),
  mockSweepRuns: vi.fn(async (..._args: unknown[]) => undefined),
  mockLoadSignals: vi.fn(),
  mockLoadHashes: vi.fn(),
  mockRecordSkipped: vi.fn(),
  mockSweepLateBundles: vi.fn(),
  mockVerify: vi.fn(),
  mockRecordFinished: vi.fn(),
  mockRecordError: vi.fn(),
  mockLogInfo: vi.fn(),
  mockLogWarn: vi.fn(),
  mockLogSystemWarn: vi.fn(),
  mockOrgFromExecution: vi.fn(),
}));

type Row = Record<string, unknown>;
type UpdateCall = { table: unknown; values: Row; where?: SQL };
type SelectCall = { orderBy?: SQL; limit?: number };

// Result sets handed out in call order: direct executions first, then
// workflow runs, matching the order the reconciler queries them.
let selectResults: Row[][] = [];
let selectCalls: SelectCall[] = [];
let updateCalls: UpdateCall[] = [];
// Rows the guarded workflow UPDATE reports back; empty means another writer
// settled the row first.
let returningRows: { id: string }[] = [];

vi.mock("@/lib/db", () => ({
  db: {
    select: () => {
      const call: SelectCall = {};
      selectCalls.push(call);
      return {
        from: () => ({
          where: () => ({
            // The switch mark read (freeRunBilling) awaits the where: no row, so no mark.
            // biome-ignore lint/suspicious/noThenProperty: drizzle's builder is itself a thenable.
            then: (resolve: (value: unknown) => unknown) => resolve([]),
            orderBy: (order: SQL) => {
              call.orderBy = order;
              return {
                limit: (n: number) => {
                  call.limit = n;
                  return Promise.resolve(selectResults.shift() ?? []);
                },
              };
            },
          }),
        }),
      };
    },
    update: (table: unknown) => ({
      set: (values: Row) => {
        const call: UpdateCall = { table, values };
        updateCalls.push(call);
        return {
          where: (condition: SQL) => {
            call.where = condition;
            return {
              returning: () => Promise.resolve(returningRows),
              // biome-ignore lint/suspicious/noThenProperty: drizzle's builder is itself a thenable and the direct-execution path awaits it without returning(), so the stub has to be one too.
              then: (resolve: (value: unknown) => unknown) =>
                resolve(undefined),
            };
          },
        };
      },
    }),
  },
}));

vi.mock("@/lib/web3/verify-receipt", () => ({
  verifyExecutionReceipts: mockVerify,
  // Same predicate as the real module: a receipt is unreadable when it neither
  // verified nor came back with a conclusive status.
  hasUnreadableReceipt: (results: ReceiptVerificationResult[]) =>
    results.some(
      (result) =>
        !(
          result.verified ||
          ["success", "reverted", "safe_inner_failure"].includes(result.status)
        )
    ),
  describeVerificationFailure: (results: ReceiptVerificationResult[]) =>
    `On-chain verification failed for ${results.filter((r) => !r.verified).length} transaction`,
}));

vi.mock("@/lib/workflow/executor/helpers", () => ({
  findOrganizationIdForExecution: mockOrgFromExecution,
}));

vi.mock("@/lib/metrics/collectors/prometheus", () => ({
  recordWorkflowExecutionFinished: mockRecordFinished,
  recordWorkflowExecutionError: mockRecordError,
  recordWorkflowExecutionSkipped: mockRecordSkipped,
}));

vi.mock("@/lib/metrics/org-slug.server", () => ({
  resolveOrgSlugForCounter: vi.fn(async () => "org-a"),
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    NETWORK_RPC: "network_rpc",
    DATABASE: "database",
    TRANSACTION: "transaction",
    WORKFLOW_ENGINE: "workflow_engine",
  },
  logInfo: mockLogInfo,
  logWarn: mockLogWarn,
  logSystemWarn: mockLogSystemWarn,
}));

vi.mock("@/lib/workflow/executor/success-log-facts", () => ({
  loadSuccessLogFacts: async (executionId: string, withHashes: boolean) => ({
    hashes: withHashes ? await mockLoadHashes(executionId) : [],
    signals: await mockLoadSignals(executionId, withHashes),
    notIncludedSteps: [],
  }),
}));

vi.mock("@/lib/web3/bundles/bundle-trace", () => ({
  sweepBundleTraces: mockSweepTraces,
}));
vi.mock("@/lib/web3/bundles/run-settle", () => ({
  sweepBundleRuns: mockSweepRuns,
}));
vi.mock("@/lib/web3/bundles/late-landing-sweep", () => ({
  sweepLateBundles: mockSweepLateBundles,
}));

vi.mock("@/lib/web3/bundles/bundle-history", () => ({
  minedBundleHashFor: mockMinedBundleHashFor,
}));

import { reconcileUnconfirmedExecutions } from "@/lib/execute/reconcile-executions";
import { orgScope, platformScope } from "@/lib/rpc/engine/scope";
import { PlatformRpcPurpose } from "@/lib/rpc/engine/types";
import { stepOutcomeOf } from "@/lib/workflow/executor/run-outcome-keys";

const dialect = new PgDialect();
const render = (fragment: SQL | undefined) => {
  if (!fragment) {
    throw new Error("expected a SQL fragment");
  }
  return dialect.sqlToQuery(fragment);
};

const NOW = new Date("2026-09-02T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;
const CHAIN_ID = 11_155_111;
const HASH = "0xabc";

const minutesAgo = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000);

const ORG_ID = "org_1";

function directRow(overrides: Row = {}): Row {
  return {
    id: "de_1",
    organizationId: ORG_ID,
    transactionHash: HASH,
    network: String(CHAIN_ID),
    receipts: [],
    createdAt: minutesAgo(5),
    ...overrides,
  };
}

function workflowRow(overrides: Row = {}): Row {
  return {
    id: "we_1",
    workflowId: "wf_1",
    organizationId: ORG_ID,
    transactionHashes: [
      { hash: HASH, nodeId: "n1", nodeName: "Transfer", chainId: CHAIN_ID },
    ],
    startedAt: minutesAgo(5),
    ...overrides,
  };
}

function receipt(
  status: ReceiptVerificationResult["status"]
): ReceiptVerificationResult {
  return {
    hash: HASH,
    chainId: CHAIN_ID,
    verified: status === "success",
    status,
    verifiedAt: NOW.toISOString(),
  };
}

function verifyResolves(status: ReceiptVerificationResult["status"]): void {
  mockVerify.mockResolvedValue({
    allVerified: status === "success",
    results: [receipt(status)],
  });
}

// The row's entry as a settle writes it back: with the receipt it read.
const readEntry = (status: ReceiptVerificationResult["status"]) =>
  expect.objectContaining({
    hash: HASH,
    nodeId: "n1",
    verified: status === "success",
    receiptStatus: status,
    verifiedAt: NOW.toISOString(),
  });

// Each table is read twice per run (newest-first, then the oldest-first slice)
// and the stub hands out result sets in call order, so one run consumes four.
function run(
  direct: Row[],
  workflows: Row[],
  options: {
    maxRows?: number;
    budgetMs?: number;
    oldestDirect?: Row[];
    oldestWorkflows?: Row[];
  } = {}
) {
  selectResults = [
    direct,
    options.oldestDirect ?? [],
    workflows,
    options.oldestWorkflows ?? [],
  ];
  return reconcileUnconfirmedExecutions(
    NOW,
    options.maxRows ?? 2000,
    options.budgetMs ?? 60_000
  );
}

const directUpdates = () =>
  updateCalls.filter((call) => call.table === directExecutions);
const workflowUpdates = () =>
  updateCalls.filter((call) => call.table === workflowExecutions);

beforeEach(() => {
  vi.clearAllMocks();
  mockLoadSignals.mockResolvedValue({
    skippedInFlight: false,
    notIncluded: false,
  });
  mockLoadHashes.mockResolvedValue([]);
  mockSweepLateBundles.mockResolvedValue({
    examined: 0,
    landed: 0,
    replaced: 0,
    runsChecked: 0,
  });
  selectResults = [];
  selectCalls = [];
  updateCalls = [];
  returningRows = [{ id: "we_1" }];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("direct executions", () => {
  it("settles as completed once the receipt verifies", async () => {
    verifyResolves("success");

    const report = await run([directRow()], []);

    expect(report.direct).toEqual({
      examined: 1,
      completed: 1,
      failed: 0,
      stillUnconfirmed: 0,
      deferred: 0,
    });
    expect(mockVerify).toHaveBeenCalledWith(
      [{ hash: HASH, chainId: CHAIN_ID }],
      orgScope(ORG_ID)
    );
    const [update] = directUpdates();
    expect(update.values).toEqual({
      status: "completed",
      error: null,
      receipts: [
        expect.objectContaining({
          hash: HASH,
          chainId: CHAIN_ID,
          verified: true,
          receiptStatus: "success",
        }),
      ],
      completedAt: expect.any(Date),
    });
  });

  it("fails a row whose chain cannot be resolved and stamps completedAt", async () => {
    const report = await run([directRow({ network: "sepolia" })], []);

    expect(report.direct.failed).toBe(1);
    expect(mockVerify).not.toHaveBeenCalled();
    const [update] = directUpdates();
    expect(update.values).toEqual({
      status: "failed",
      error: "Unable to verify transaction: chain could not be resolved",
      receipts: [],
      completedAt: expect.any(Date),
    });
  });

  it("fails a conclusively reverted transaction", async () => {
    verifyResolves("reverted");

    const report = await run([directRow()], []);

    expect(report.direct.failed).toBe(1);
    expect(directUpdates()[0].values).toEqual(
      expect.objectContaining({
        status: "failed",
        error: expect.stringContaining("On-chain verification failed"),
        completedAt: expect.any(Date),
      })
    );
  });

  it("keeps a young unreadable row open and only refreshes its receipts", async () => {
    verifyResolves("not_found");

    const report = await run([directRow()], []);

    expect(report.direct.stillUnconfirmed).toBe(1);
    const [update] = directUpdates();
    expect(Object.keys(update.values)).toEqual(["receipts"]);
    expect(update.values.receipts).toEqual([
      expect.objectContaining({ receiptStatus: "not_found", verified: false }),
    ]);
  });

  it("treats a transaction unseen for 24h as dropped", async () => {
    verifyResolves("not_found");

    const report = await run(
      [directRow({ createdAt: new Date(NOW.getTime() - 25 * HOUR_MS) })],
      []
    );

    expect(report.direct.failed).toBe(1);
    expect(directUpdates()[0].values).toEqual(
      expect.objectContaining({
        status: "failed",
        error: expect.stringContaining("dropped after 24h"),
        completedAt: expect.any(Date),
      })
    );
  });

  it("guards every write on the row still being unconfirmed", async () => {
    verifyResolves("success");

    await run([directRow()], []);

    const { sql, params } = render(directUpdates()[0].where);
    expect(sql).toMatch(/"id" = \$1 and .*"status" = \$2/);
    expect(params).toEqual(["de_1", "unconfirmed"]);
  });

  it("does not tally a settle another writer won the race for", async () => {
    verifyResolves("success");
    returningRows = [];

    const report = await run([directRow()], []);

    expect(directUpdates()).toHaveLength(1);
    expect(report.direct).toEqual({
      examined: 1,
      completed: 0,
      failed: 0,
      stillUnconfirmed: 1,
      deferred: 0,
    });
  });
});

describe("workflow runs", () => {
  it("fails a run with no verifiable hashes and stamps completedAt", async () => {
    const report = await run(
      [],
      [
        workflowRow({
          transactionHashes: [
            { hash: HASH, nodeId: "n1", nodeName: "Transfer" },
          ],
        }),
      ]
    );

    expect(report.workflows.failed).toBe(1);
    expect(mockVerify).not.toHaveBeenCalled();
    const [update] = workflowUpdates();
    expect(update.values).toEqual({
      status: "error",
      error: "On-chain verification failed: no verifiable transaction hashes",
      completedAt: expect.any(Date),
    });
    expect(mockRecordFinished).toHaveBeenCalledTimes(1);
    expect(mockRecordFinished).toHaveBeenCalledWith({
      status: "error",
      orgSlug: "org-a",
      errorType: "na",
    });
  });

  it("settles a verified run as success and emits one finished sample", async () => {
    verifyResolves("success");

    const report = await run([], [workflowRow()]);

    expect(report.workflows.completed).toBe(1);
    expect(workflowUpdates()[0].values).toEqual({
      status: "success",
      error: null,
      completedAt: expect.any(Date),
      transactionHashes: [readEntry("success")],
      errorCode: null,
    });
    expect(mockRecordFinished).toHaveBeenCalledTimes(1);
    expect(mockRecordFinished).toHaveBeenCalledWith({
      status: "success",
      orgSlug: "org-a",
      errorType: "na",
    });
  });

  it("reads a run's receipts on its organization's routes", async () => {
    verifyResolves("success");

    await run([], [workflowRow()]);

    expect(mockVerify).toHaveBeenCalledWith(
      [{ hash: HASH, chainId: CHAIN_ID }],
      orgScope(ORG_ID)
    );
    expect(mockOrgFromExecution).not.toHaveBeenCalled();
  });

  it("resolves the organization through the workflow for a run that predates the column", async () => {
    verifyResolves("success");
    mockOrgFromExecution.mockResolvedValueOnce("org_legacy");

    await run([], [workflowRow({ organizationId: null })]);

    expect(mockOrgFromExecution).toHaveBeenCalledWith("we_1");
    expect(mockVerify).toHaveBeenCalledWith(
      [{ hash: HASH, chainId: CHAIN_ID }],
      orgScope("org_legacy")
    );
  });

  it("verifies a run with no organization on KeeperHub's endpoints", async () => {
    verifyResolves("success");
    mockOrgFromExecution.mockResolvedValueOnce(null);

    await run([], [workflowRow({ organizationId: null })]);

    expect(mockVerify).toHaveBeenCalledWith(
      [{ hash: HASH, chainId: CHAIN_ID }],
      platformScope(PlatformRpcPurpose.NO_ORGANIZATION)
    );
  });

  it("settles a verified run with a not-included step as not_landed, not success", async () => {
    verifyResolves("success");
    mockLoadSignals.mockResolvedValue({
      skippedInFlight: true,
      notIncluded: true,
    });

    await run([], [workflowRow()]);

    expect(mockLoadSignals).toHaveBeenCalledWith("we_1", false);
    expect(workflowUpdates()[0].values).toEqual({
      status: "not_landed",
      error: expect.stringContaining("Not landed: a bundle in this run"),
      completedAt: expect.any(Date),
      transactionHashes: [readEntry("success")],
      errorCode: null,
    });
    expect(mockRecordFinished).toHaveBeenCalledWith({
      status: "not_landed",
      orgSlug: "org-a",
      errorType: "na",
    });
  });

  it("settles a sent run whose bundle step skipped in flight as skipped", async () => {
    verifyResolves("success");
    mockLoadSignals.mockResolvedValue({
      skippedInFlight: true,
      notIncluded: false,
    });

    await run([], [workflowRow()]);

    expect(workflowUpdates()[0].values.status).toBe("skipped");
  });

  describe("a success finalize that could not read its logs (no hashes on the row)", () => {
    it("settles success from the logs when they hold no hash and no signal", async () => {
      const report = await run([], [workflowRow({ transactionHashes: [] })]);

      expect(mockLoadSignals).toHaveBeenCalledWith("we_1", true);
      expect(mockVerify).not.toHaveBeenCalled();
      expect(report.workflows.completed).toBe(1);
      expect(workflowUpdates()[0].values).toEqual({
        status: "success",
        error: null,
        completedAt: expect.any(Date),
        errorCode: null,
      });
    });

    it("settles not_landed from the logs, never success", async () => {
      mockLoadSignals.mockResolvedValue({
        skippedInFlight: false,
        notIncluded: true,
      });

      await run([], [workflowRow({ transactionHashes: null })]);

      expect(workflowUpdates()[0].values.status).toBe("not_landed");
    });

    it("settles skipped and counts it as a skip, not a finished run", async () => {
      mockLoadSignals.mockResolvedValue({
        skippedInFlight: true,
        notIncluded: false,
      });

      await run([], [workflowRow({ transactionHashes: [] })]);

      expect(workflowUpdates()[0].values.status).toBe("skipped");
      expect(mockRecordSkipped).toHaveBeenCalledWith({
        orgSlug: "org-a",
        reason: "bundle_in_flight",
      });
      expect(mockRecordFinished).not.toHaveBeenCalled();
    });

    it("settles a waiting run Skipped with its code, billed, counted as a waiting skip", async () => {
      mockLoadSignals.mockResolvedValue({
        skippedInFlight: false,
        notIncluded: false,
        waiting: true,
        bundleSent: false,
      });

      await run([], [workflowRow({ transactionHashes: [] })]);

      expect(workflowUpdates()[0].values).toMatchObject({
        status: "skipped",
        error: expect.stringMatching(/^Waiting:/),
        errorCode: "bundle-waiting",
      });
      // The settle leaves billable as inserted: a waiting run is billed.
      expect(workflowUpdates()[0].values).not.toHaveProperty("billable");
      expect(mockRecordSkipped).toHaveBeenCalledWith({
        orgSlug: "org-a",
        reason: "bundle_waiting",
      });
    });

    it("verifies the logged hashes and writes them with the settle", async () => {
      verifyResolves("success");
      const logged = [
        { hash: HASH, nodeId: "n1", nodeName: "Transfer", chainId: CHAIN_ID },
      ];
      mockLoadHashes.mockResolvedValue(logged);

      await run([], [workflowRow({ transactionHashes: [] })]);

      expect(mockVerify).toHaveBeenCalledWith(
        [{ hash: HASH, chainId: CHAIN_ID }],
        orgScope(ORG_ID)
      );
      expect(workflowUpdates()[0].values).toEqual({
        status: "success",
        error: null,
        completedAt: expect.any(Date),
        errorCode: null,
        transactionHashes: [readEntry("success")],
      });
    });

    it("writes the logged hashes with a failed settle too", async () => {
      verifyResolves("reverted");
      const logged = [
        { hash: HASH, nodeId: "n1", nodeName: "Transfer", chainId: CHAIN_ID },
      ];
      mockLoadHashes.mockResolvedValue(logged);

      const report = await run([], [workflowRow({ transactionHashes: [] })]);

      expect(report.workflows.failed).toBe(1);
      expect(workflowUpdates()[0].values).toEqual({
        status: "error",
        error: expect.stringContaining("On-chain verification failed"),
        completedAt: expect.any(Date),
        transactionHashes: [readEntry("reverted")],
      });
    });

    it("fails the run, as finalize does, when a logged hash has no chainId", async () => {
      const logged = [
        { hash: HASH, nodeId: "n1", nodeName: "Transfer", chainId: CHAIN_ID },
        { hash: "0xdef", nodeId: "n2", nodeName: "Transfer" },
      ];
      mockLoadHashes.mockResolvedValue(logged);

      const report = await run([], [workflowRow({ transactionHashes: [] })]);

      expect(mockVerify).not.toHaveBeenCalled();
      expect(report.workflows.failed).toBe(1);
      expect(workflowUpdates()[0].values).toEqual({
        status: "error",
        error:
          "On-chain verification failed: missing chainId for one or more transaction hashes",
        completedAt: expect.any(Date),
        transactionHashes: logged,
      });
    });

    it("leaves the run unconfirmed, unwritten and uncounted when the log read throws", async () => {
      mockLoadHashes.mockRejectedValue(new Error("db down"));

      const report = await run([], [workflowRow({ transactionHashes: [] })]);

      expect(report.workflows.stillUnconfirmed).toBe(1);
      expect(report.workflows.completed).toBe(0);
      expect(report.workflows.failed).toBe(0);
      expect(workflowUpdates()).toHaveLength(0);
      expect(mockRecordFinished).not.toHaveBeenCalled();
      expect(mockRecordError).not.toHaveBeenCalled();
    });

    it("leaves a run held open by its own failure to the failure path", async () => {
      await run(
        [],
        [
          workflowRow({
            transactionHashes: [],
            errorType: "user",
            error: "boom",
          }),
        ]
      );

      expect(mockLoadSignals).not.toHaveBeenCalled();
      expect(workflowUpdates()[0].values.status).toBe("error");
    });
  });

  it("runs the late bundle sweep with the time left, and reports it", async () => {
    mockSweepLateBundles.mockResolvedValue({
      examined: 2,
      landed: 1,
      replaced: 1,
      runsChecked: 3,
    });

    const report = await run([], []);

    expect(mockSweepLateBundles).toHaveBeenCalledWith(NOW, expect.any(Number));
    expect(report.lateBundles).toEqual({
      examined: 2,
      landed: 1,
      replaced: 1,
      runsChecked: 3,
    });
  });

  it.each([
    [undefined, 0],
    ["off", 0],
    ["percent:50", 0],
    ["orgs:org-1", 10_000],
    ["all", 10_000],
  ])(
    "sweeps the bundle runs last; the sweeps before it leave it a share only with the rollout %s on",
    async (rollout, shareMs) => {
      vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", rollout);
      await run([], []);
      vi.unstubAllEnvs();
      const [late, traces, runs] = [
        mockSweepLateBundles,
        mockSweepTraces,
        mockSweepRuns,
      ].map((sweep) => ({
        order: sweep.mock.invocationCallOrder.at(-1) ?? 0,
        deadline: sweep.mock.calls.at(-1)?.[1] as number,
      }));
      expect(late.order).toBeLessThan(traces.order);
      expect(traces.order).toBeLessThan(runs.order);
      expect(traces.deadline).toBe(late.deadline);
      expect(runs.deadline - traces.deadline).toBe(shareMs);
    }
  );

  it("keeps the report when the bundle run sweep fails", async () => {
    mockSweepRuns.mockRejectedValueOnce(new Error("db down"));
    await expect(run([], [])).resolves.toBeDefined();
    expect(mockLogSystemWarn).toHaveBeenCalled();
  });

  it("keeps the report when the late bundle sweep fails", async () => {
    mockSweepLateBundles.mockRejectedValue(new Error("db down"));

    const report = await run([], []);

    expect(report.lateBundles).toEqual({
      examined: 0,
      landed: 0,
      replaced: 0,
      runsChecked: 0,
    });
    expect(mockLogSystemWarn).toHaveBeenCalled();
  });

  it("emits no finished sample when another writer settled the row first", async () => {
    verifyResolves("success");
    returningRows = [];

    await run([], [workflowRow()]);

    expect(workflowUpdates()).toHaveLength(1);
    expect(mockRecordFinished).not.toHaveBeenCalled();
  });

  it("guards the settle on the row still being unconfirmed", async () => {
    verifyResolves("success");

    await run([], [workflowRow()]);

    const { sql, params } = render(workflowUpdates()[0].where);
    expect(sql).toMatch(/"id" = \$1 and .*"status" = \$2/);
    expect(params).toEqual(["we_1", "unconfirmed"]);
  });

  it("keeps a young run with an unreadable receipt open without writing", async () => {
    verifyResolves("timeout");

    const report = await run([], [workflowRow()]);

    expect(report.workflows.stillUnconfirmed).toBe(1);
    expect(workflowUpdates()).toHaveLength(0);
    expect(mockRecordFinished).not.toHaveBeenCalled();
  });

  it("leaves a run open and warns when the lookup throws", async () => {
    mockVerify.mockRejectedValue(new Error("rpc unreachable"));

    const report = await run([], [workflowRow()]);

    expect(report.workflows.stillUnconfirmed).toBe(1);
    expect(workflowUpdates()).toHaveLength(0);
    expect(mockLogSystemWarn).toHaveBeenCalledWith(
      "network_rpc",
      expect.stringContaining("leaving it open"),
      expect.any(Error),
      { execution_id: "we_1" }
    );
  });
});

/**
 * KEEP-1281 opened a second route into `unconfirmed`: a run that failed on its
 * own and is held open only because a failed step left a transaction in
 * flight. Such a row carries a classification (error_type), and the whole
 * point of that column here is that verifying its hashes must never promote it
 * to success -- the steps after the failure never ran, so the run did not
 * succeed no matter what the chain says about the transaction.
 */
describe("workflow runs held open by their own failure", () => {
  const failureRow = (overrides: Row = {}) =>
    workflowRow({
      errorType: "system",
      errorCategory: "workflow_engine",
      error: "Step 3 rejected the payload",
      ...overrides,
    });

  it("settles as error with the original failure even when every hash verifies", async () => {
    verifyResolves("success");

    const report = await run([], [failureRow()]);

    expect(report.workflows.completed).toBe(0);
    expect(report.workflows.failed).toBe(1);
    // system_error, not plain error: the finalizer would have written the
    // split, and passing through `unconfirmed` must not flatten it.
    expect(workflowUpdates()[0].values).toEqual({
      status: "system_error",
      error: "Step 3 rejected the payload",
      completedAt: expect.any(Date),
      transactionHashes: [readEntry("success")],
    });
    expect(mockRecordFinished).toHaveBeenCalledWith({
      status: "system_error",
      orgSlug: "org-a",
      errorType: "system",
    });
    // The finalizer skips this counter for every unconfirmed row, so it is
    // emitted here instead - once, when the row reaches a terminal state.
    expect(mockRecordError).toHaveBeenCalledWith({
      orgSlug: "org-a",
      errorCategory: "workflow_engine",
      errorType: "system",
    });
  });

  it("settles a user-classified failure as plain error, not system_error", () => {
    verifyResolves("success");

    return run([], [failureRow({ errorType: "user" })]).then(() => {
      expect(workflowUpdates()[0].values).toEqual({
        status: "error",
        error: "Step 3 rejected the payload",
        completedAt: expect.any(Date),
        transactionHashes: [readEntry("success")],
      });
    });
  });

  describe("a funding shortfall stored as system", () => {
    const shortfall =
      'Contract call failed: Transaction send outcome could not be determined (RPC failed on both endpoints. Primary: insufficient funds for intrinsic transaction cost (transaction="[REDACTED-SIGNED-TX]", code=INSUFFICIENT_FUNDS). Fallback: could not coalesce error (error={ "code": -32000, "message": "already known" }))';
    const shortfallRow = (overrides: Row = {}) =>
      failureRow({
        errorCategory: "transaction",
        error: shortfall,
        startedAt: new Date(NOW.getTime() - 25 * HOUR_MS),
        ...overrides,
      });

    it("settles as a user error with no system code, and the metric says user", async () => {
      verifyResolves("not_found");

      const report = await run([], [shortfallRow()]);

      expect(report.workflows.failed).toBe(1);
      expect(workflowUpdates()[0].values).toEqual({
        status: "error",
        error: shortfall,
        completedAt: expect.any(Date),
        transactionHashes: [readEntry("not_found")],
        errorType: "user",
        errorCategory: "transaction",
        errorCode: null,
      });
      expect(mockRecordFinished).toHaveBeenCalledWith({
        status: "error",
        orgSlug: "org-a",
        errorType: "user",
      });
      expect(mockRecordError).toHaveBeenCalledWith({
        orgSlug: "org-a",
        errorCategory: "transaction",
        errorType: "user",
      });
    });

    it("settles as a user error when no hash can be verified", async () => {
      await run(
        [],
        [
          shortfallRow({
            transactionHashes: [
              { hash: HASH, nodeId: "n1", nodeName: "Transfer" },
            ],
          }),
        ]
      );

      expect(workflowUpdates()[0].values).toEqual({
        status: "error",
        error: shortfall,
        completedAt: expect.any(Date),
        errorType: "user",
        errorCategory: "transaction",
        errorCode: null,
      });
    });

    it("keeps a young run open while its broadcast is unreadable", async () => {
      verifyResolves("timeout");

      const report = await run(
        [],
        [shortfallRow({ startedAt: minutesAgo(5) })]
      );

      expect(report.workflows.stillUnconfirmed).toBe(1);
      expect(workflowUpdates()).toHaveLength(0);
    });

    it("keeps a system failure with any other message system_error", async () => {
      verifyResolves("not_found");

      await run([], [shortfallRow({ error: "Step 3 rejected the payload" })]);

      expect(workflowUpdates()[0].values).toEqual({
        status: "system_error",
        error: "Step 3 rejected the payload",
        completedAt: expect.any(Date),
        transactionHashes: [readEntry("not_found")],
      });
      expect(mockRecordError).toHaveBeenCalledWith({
        orgSlug: "org-a",
        errorCategory: "transaction",
        errorType: "system",
      });
    });

    it("leaves a user row as stored", async () => {
      verifyResolves("not_found");

      await run([], [shortfallRow({ errorType: "user" })]);

      expect(workflowUpdates()[0].values).toEqual({
        status: "error",
        error: shortfall,
        completedAt: expect.any(Date),
        transactionHashes: [readEntry("not_found")],
      });
      expect(mockRecordError).toHaveBeenCalledWith({
        orgSlug: "org-a",
        errorCategory: "transaction",
        errorType: "user",
      });
    });

    it("leaves a provider row as stored", async () => {
      verifyResolves("not_found");

      await run([], [shortfallRow({ errorType: "provider" })]);

      expect(workflowUpdates()[0].values).toMatchObject({
        status: "system_error",
      });
      expect(workflowUpdates()[0].values).not.toHaveProperty("errorType");
    });
  });

  it("keeps a young run open while its broadcast is unreadable", async () => {
    verifyResolves("timeout");

    const report = await run([], [failureRow()]);

    expect(report.workflows.stillUnconfirmed).toBe(1);
    expect(workflowUpdates()).toHaveLength(0);
  });

  it("keeps the original failure when an aged broadcast is written off as dropped", async () => {
    verifyResolves("not_found");

    const report = await run(
      [],
      [failureRow({ startedAt: new Date(NOW.getTime() - 25 * HOUR_MS) })]
    );

    expect(report.workflows.failed).toBe(1);
    expect(workflowUpdates()[0].values).toEqual({
      status: "system_error",
      error: "Step 3 rejected the payload",
      completedAt: expect.any(Date),
      transactionHashes: [readEntry("not_found")],
    });
  });

  it("settles with the original failure when no hash can be verified", async () => {
    const report = await run(
      [],
      [
        failureRow({
          transactionHashes: [
            { hash: HASH, nodeId: "n1", nodeName: "Transfer" },
          ],
        }),
      ]
    );

    expect(report.workflows.failed).toBe(1);
    expect(mockVerify).not.toHaveBeenCalled();
    expect(workflowUpdates()[0].values).toEqual({
      status: "system_error",
      error: "Step 3 rejected the payload",
      completedAt: expect.any(Date),
    });
  });
});

describe("scheduling safety", () => {
  it("reads each table newest first up to the row cap, plus an oldest-first slice", async () => {
    verifyResolves("success");

    await run([], [], { maxRows: 2000 });

    expect(selectCalls).toHaveLength(4);
    expect(selectCalls.map((call) => render(call.orderBy).sql)).toEqual([
      '"direct_executions"."created_at" desc',
      '"direct_executions"."created_at" asc',
      '"workflow_executions"."started_at" desc',
      '"workflow_executions"."started_at" asc',
    ]);
    expect(selectCalls.map((call) => call.limit)).toEqual([
      2000, 100, 2000, 100,
    ]);
  });

  it("never asks for a slice wider than the row cap", async () => {
    verifyResolves("success");

    await run([], [], { maxRows: 10 });

    expect(selectCalls.map((call) => call.limit)).toEqual([10, 10, 10, 10]);
  });

  it("examines the oldest slice before the newest-first sweep", async () => {
    verifyResolves("success");

    await run([directRow({ id: "de_new" })], [], {
      oldestDirect: [directRow({ id: "de_old" })],
    });

    const settled = directUpdates().map((call) => render(call.where).params[0]);
    expect(settled).toEqual(["de_old", "de_new"]);
  });

  it("examines a row returned by both reads only once", async () => {
    verifyResolves("success");
    const row = directRow({ id: "de_1" });

    const report = await run([row], [], { oldestDirect: [row] });

    expect(report.direct.examined).toBe(1);
    expect(directUpdates()).toHaveLength(1);
  });

  it("reaches the tail of a backlog larger than the row cap", async () => {
    verifyResolves("success");
    // The newest-first read is capped at 2 rows and can never see de_tail; the
    // oldest-first slice is the only thing that settles it.
    const newest = [directRow({ id: "de_a" }), directRow({ id: "de_b" })];

    await run(newest, [], {
      maxRows: 2,
      oldestDirect: [directRow({ id: "de_tail" })],
    });

    const settled = directUpdates().map((call) => render(call.where).params[0]);
    expect(settled).toEqual(["de_tail", "de_a", "de_b"]);
  });

  it("examines every row it read rather than the first 200", async () => {
    verifyResolves("success");
    const rows = Array.from({ length: 450 }, (_, i) =>
      directRow({ id: `de_${i}` })
    );

    const report = await run(rows, []);

    expect(report.direct.examined).toBe(450);
    expect(report.direct.deferred).toBe(0);
    expect(mockVerify).toHaveBeenCalledTimes(450);
  });

  it("stops at the time budget, splitting it so direct rows cannot starve workflows", async () => {
    // Each lookup costs 20s of wall clock. With a 60s budget direct rows get
    // the first 30s (two lookups) and workflows the remainder (one lookup).
    mockVerify.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 20_000);
      return { allVerified: true, results: [receipt("success")] };
    });
    const direct = Array.from({ length: 10 }, (_, i) =>
      directRow({ id: `de_${i}` })
    );
    const workflows = Array.from({ length: 10 }, (_, i) =>
      workflowRow({ id: `we_${i}` })
    );

    const report = await run(direct, workflows, { budgetMs: 60_000 });

    expect(report.direct.examined).toBe(2);
    expect(report.direct.deferred).toBe(8);
    expect(report.workflows.examined).toBe(1);
    expect(report.workflows.deferred).toBe(9);
    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining("Time budget exhausted"),
      { direct_deferred: "8", workflow_deferred: "9", budget_ms: "60000" }
    );
  });

  it("rolls unused direct budget over to workflow rows", async () => {
    mockVerify.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 20_000);
      return { allVerified: true, results: [receipt("success")] };
    });
    const workflows = Array.from({ length: 10 }, (_, i) =>
      workflowRow({ id: `we_${i}` })
    );

    const report = await run([], workflows, { budgetMs: 60_000 });

    expect(report.workflows.examined).toBe(3);
    expect(report.workflows.deferred).toBe(7);
  });

  it.each([
    [undefined, 6],
    ["all", 5],
  ])(
    "ends the workflow rows before the bundle run sweep's share, with the rollout %s",
    async (rollout, examined) => {
      vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", rollout);
      mockVerify.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 10_000);
        return { allVerified: true, results: [receipt("success")] };
      });
      const workflows = Array.from({ length: 10 }, (_, i) =>
        workflowRow({ id: `we_${i}` })
      );
      const report = await run([], workflows, { budgetMs: 60_000 });
      vi.unstubAllEnvs();
      expect(report.workflows.examined).toBe(examined);
    }
  );

  it("does not warn when everything was examined", async () => {
    verifyResolves("success");

    await run([directRow()], [workflowRow()]);

    expect(mockLogWarn).not.toHaveBeenCalled();
    expect(mockLogInfo).toHaveBeenCalledWith(
      "[Reconciler] Settled unconfirmed executions",
      expect.objectContaining({ direct_examined: "1", workflow_examined: "1" })
    );
  });
});

describe("runs that sent a bundle", () => {
  const bundleSignals = {
    skippedInFlight: false,
    notIncluded: false,
    bundleSent: true,
  };

  it("a mined revert says the wallet paid its gas", async () => {
    verifyResolves("reverted");
    mockLoadSignals.mockResolvedValue(bundleSignals);
    await run([], [workflowRow()]);
    expect(workflowUpdates()[0].values).toMatchObject({
      status: "error",
      error:
        "On-chain verification failed for 1 transaction; the wallet paid its gas",
    });
  });

  it("a run with no bundle step keeps the plain revert text", async () => {
    verifyResolves("reverted");
    await run([], [workflowRow()]);
    expect(workflowUpdates()[0].values).toMatchObject({
      error: "On-chain verification failed for 1 transaction",
    });
  });

  it("reads the bundle rows for a hash not found only when the run sent a bundle", async () => {
    verifyResolves("not_found");
    await run([], [workflowRow({ startedAt: minutesAgo(25 * 60) })]);
    expect(mockMinedBundleHashFor).not.toHaveBeenCalled();

    vi.clearAllMocks();
    updateCalls = [];
    verifyResolves("not_found");
    mockLoadSignals.mockResolvedValue(bundleSignals);
    mockMinedBundleHashFor.mockResolvedValue(undefined);
    await run([], [workflowRow({ startedAt: minutesAgo(25 * 60) })]);
    expect(mockMinedBundleHashFor).toHaveBeenCalledWith("we_1", CHAIN_ID, HASH);
  });

  it("warns, and verifies the hash as is, when the bundle row read fails", async () => {
    verifyResolves("not_found");
    mockLoadSignals.mockResolvedValue(bundleSignals);
    mockMinedBundleHashFor.mockRejectedValue(new Error("db down"));
    await run([], [workflowRow({ startedAt: minutesAgo(25 * 60) })]);
    expect(mockLogSystemWarn).toHaveBeenCalledWith(
      "database",
      "[Reconcile] Could not read a run's bundle row",
      expect.any(Error),
      { execution_id: "we_1" }
    );
    expect(mockVerify).toHaveBeenCalledTimes(1);
  });
});

describe("a settle writes back the receipts it read", () => {
  const WRITE = "web3/write-contract";
  // A hash listed at finalize, unread then: a public copy not mined yet.
  const unread = {
    hash: HASH,
    nodeId: "n1",
    nodeName: "Keeper call",
    chainId: CHAIN_ID,
    verified: false,
    receiptStatus: "not_found",
  };
  const pendingCopy = {
    nodeId: "n1",
    nodeType: WRITE,
    status: "success",
    output: {
      route: "bundle-and-public",
      included: false,
      pending: true,
      transactionHash: HASH,
    },
  };
  const bundleSignals = {
    skippedInFlight: false,
    notIncluded: false,
    bundleSent: true,
  };
  const settled = () => {
    const { status, transactionHashes } = workflowUpdates()[0].values as {
      status: string;
      transactionHashes?: [];
    };
    return { status, transactionHashes };
  };

  it("a run whose hash was unread at finalize settles Success with that entry verified", async () => {
    verifyResolves("success");
    await run([], [workflowRow({ transactionHashes: [unread] })]);
    expect(settled()).toEqual({
      status: "success",
      transactionHashes: [readEntry("success")],
    });
  });

  it("a one-pass public copy that reverts later: Error, and the step shows Reverted late", async () => {
    verifyResolves("reverted");
    mockLoadSignals.mockResolvedValue(bundleSignals);
    await run([], [workflowRow({ transactionHashes: [unread] })]);
    const settledRun = settled();
    expect(settledRun.status).toBe("error");
    expect(stepOutcomeOf(pendingCopy, settledRun)).toBe("landed-late-reverted");
  });

  it("loop back: pass 1's copy mined later, pass 2 missed: Not landed, pass 1 Landed late, pass 2 Not included", async () => {
    verifyResolves("success");
    mockLoadSignals.mockResolvedValue({ ...bundleSignals, notIncluded: true });
    await run([], [workflowRow({ transactionHashes: [unread] })]);
    const settledRun = settled();
    expect(settledRun.status).toBe("not_landed");
    expect(stepOutcomeOf({ ...pendingCopy, passes: 2 }, settledRun)).toBe(
      "landed-late"
    );
    // Without the receipt written back, pass 1 read as a dropped copy.
    const missedPass = {
      ...pendingCopy,
      passes: 2,
      output: { route: "bundle", notIncludedReason: "not-picked" },
    };
    expect(stepOutcomeOf(missedPass, settledRun)).toBe("not-included");
  });

  it("loop back: pass 1's copy swapped for its sibling hash, which reverted: Error, pass 1 Reverted late by signedAs, pass 2 Not included", async () => {
    const MINED = "0xdef";
    mockVerify
      .mockResolvedValueOnce({
        allVerified: false,
        results: [receipt("not_found")],
      })
      .mockResolvedValueOnce({
        allVerified: false,
        results: [{ ...receipt("reverted"), hash: MINED }],
      });
    mockLoadSignals.mockResolvedValue({ ...bundleSignals, notIncluded: true });
    mockMinedBundleHashFor.mockResolvedValue(MINED);
    await run([], [workflowRow({ transactionHashes: [unread] })]);
    const settledRun = settled();
    expect(settledRun.status).toBe("error");
    expect(settledRun.transactionHashes).toEqual([
      expect.objectContaining({
        hash: MINED,
        signedAs: HASH,
        receiptStatus: "reverted",
      }),
    ]);
    expect(stepOutcomeOf({ ...pendingCopy, passes: 2 }, settledRun)).toBe(
      "landed-late-reverted"
    );
    const missedPass = {
      ...pendingCopy,
      passes: 2,
      output: { route: "bundle", notIncludedReason: "not-picked" },
    };
    expect(stepOutcomeOf(missedPass, settledRun)).toBe("not-included");
  });

  it("a second swap keeps the first signedAs: the step row's own hash still matches", async () => {
    const FIRST = "0xdef";
    const SECOND = "0xfed";
    mockVerify
      .mockResolvedValueOnce({
        allVerified: false,
        results: [{ ...receipt("not_found"), hash: FIRST }],
      })
      .mockResolvedValueOnce({
        allVerified: true,
        results: [{ ...receipt("success"), hash: SECOND }],
      });
    mockLoadSignals.mockResolvedValue({ ...bundleSignals, notIncluded: true });
    mockMinedBundleHashFor.mockResolvedValue(SECOND);
    const swapped = { ...unread, hash: FIRST, signedAs: HASH };
    await run([], [workflowRow({ transactionHashes: [swapped] })]);
    const settledRun = settled();
    expect(mockMinedBundleHashFor).toHaveBeenCalledWith(
      "we_1",
      CHAIN_ID,
      FIRST
    );
    expect(settledRun.transactionHashes).toEqual([
      expect.objectContaining({
        hash: SECOND,
        signedAs: HASH,
        receiptStatus: "success",
      }),
    ]);
    expect(stepOutcomeOf({ ...pendingCopy, passes: 2 }, settledRun)).toBe(
      "landed-late"
    );
  });
});
