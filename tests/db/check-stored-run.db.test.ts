/** The stored run check against a real Postgres: the unit suite stubs the query. */

import "dotenv/config";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  organization,
  users,
  workflowExecutionLogs,
  workflowExecutions,
  workflows,
} from "../../lib/db/schema";
import {
  checkStoredRunStep,
  closeUncheckedRunStep,
} from "../../lib/workflow/executor/check-stored-run.step";

vi.mock("server-only", () => ({}));
// tests/setup.ts globally stubs @/lib/db. The whole point here is the SQL.
vi.unmock("@/lib/db");

const queryClient = postgres(process.env.DATABASE_URL ?? "", { max: 2 });
const testDb = drizzle(queryClient);

const PREFIX = "test_stored_run_";
const USER = `${PREFIX}user`;
const ORG = `${PREFIX}org`;
const WORKFLOW = `${PREFIX}wf`;
const RUNNING = `${PREFIX}running`;
const FINISHED = `${PREFIX}finished`;
const OLD_ROW = `${PREFIX}old_row`;
const STARTED = `${PREFIX}started`;
const UNCHECKED = `${PREFIX}unchecked`;
const REAPED = `${PREFIX}reaped`;
const REAPED_LATER = `${PREFIX}reaped_later`;
const REAPED_WITH_STEP = `${PREFIX}reaped_with_step`;
const SKIP_WORKFLOW = `${PREFIX}skip_wf`;
const REAPED_SKIP = `${PREFIX}reaped_skip`;
const IDS = {
  executionId: RUNNING,
  workflowId: WORKFLOW,
  organizationId: ORG,
  createdBy: USER,
};

async function cleanUp(): Promise<void> {
  await testDb
    .delete(workflowExecutionLogs)
    .where(
      inArray(workflowExecutionLogs.executionId, [STARTED, REAPED_WITH_STEP])
    );
  await testDb
    .delete(workflowExecutions)
    .where(inArray(workflowExecutions.workflowId, [WORKFLOW, SKIP_WORKFLOW]));
  await testDb
    .delete(workflows)
    .where(inArray(workflows.id, [WORKFLOW, SKIP_WORKFLOW]));
  await testDb.delete(organization).where(eq(organization.id, ORG));
  await testDb.delete(users).where(eq(users.id, USER));
}

beforeAll(async () => {
  await cleanUp();
  const now = new Date();
  await testDb.insert(users).values({
    id: USER,
    name: "t",
    email: `${USER}@test.local`,
    createdAt: now,
    updatedAt: now,
  });
  await testDb
    .insert(organization)
    .values({ id: ORG, name: "t", slug: ORG, createdAt: now });
  const workflow = { name: "t", userId: USER, organizationId: ORG, edges: [] };
  const blockTrigger = {
    data: {
      type: "trigger",
      config: { triggerType: "Block", network: "1", skipIfRunning: true },
    },
  };
  await testDb.insert(workflows).values([
    { ...workflow, id: WORKFLOW, nodes: [] },
    { ...workflow, id: SKIP_WORKFLOW, nodes: [blockTrigger] },
  ]);
  const row = { workflowId: WORKFLOW, userId: USER, organizationId: ORG };
  const reaped = {
    ...row,
    status: "system_error",
    errorCode: "P-0001",
    error: "timed out",
  } as const;
  await testDb.insert(workflowExecutions).values([
    { ...reaped, id: REAPED },
    { ...reaped, id: REAPED_WITH_STEP },
    { ...reaped, id: REAPED_LATER, errorCode: "E-0001" },
    { ...reaped, id: REAPED_SKIP, workflowId: SKIP_WORKFLOW },
    { ...row, id: RUNNING, status: "running" },
    { ...row, id: FINISHED, status: "success" },
    { ...row, id: STARTED, status: "running" },
    { ...row, id: UNCHECKED, status: "running" },
    { ...row, id: OLD_ROW, status: "pending", organizationId: null },
  ]);
  await testDb.insert(workflowExecutionLogs).values(
    [STARTED, REAPED_WITH_STEP].map((executionId) => ({
      executionId,
      nodeId: "n",
      nodeName: "n",
      nodeType: "trigger",
      status: "success" as const,
    }))
  );
});

afterAll(async () => {
  await cleanUp();
  await queryClient.end();
});

describe("stored run check (real database)", () => {
  it.each([
    ["a running run", {}, null],
    ["a row without its own organization", { executionId: OLD_ROW }, null],
    ["a finished run", { executionId: FINISHED }, "not_startable"],
    ["an unknown run", { executionId: `${PREFIX}none` }, "unknown_execution"],
    ["another workflow", { workflowId: "other" }, "workflow_mismatch"],
    [
      "another organization",
      { organizationId: "other" },
      "organization_mismatch",
    ],
    ["another creator", { createdBy: "other" }, "creator_mismatch"],
  ])("answers for %s", async (_name, change, reason) => {
    expect(await checkStoredRunStep({ ...IDS, ...change })).toEqual(
      reason ? { allowed: false, reason } : { allowed: true }
    );
  });

  it("puts a timed out run that never started back to running", async () => {
    const ids = { ...IDS, executionId: REAPED };
    expect(await checkStoredRunStep(ids)).toEqual({ allowed: true });
    // The engine asks again when it loses the answer.
    expect(await checkStoredRunStep(ids)).toEqual({ allowed: true });
    const [row] = await testDb
      .select()
      .from(workflowExecutions)
      .where(eq(workflowExecutions.id, REAPED));
    expect(row).toMatchObject({
      status: "running",
      error: null,
      errorCode: null,
      completedAt: null,
    });
  });

  it.each([
    ["timed out while running", REAPED_LATER, WORKFLOW],
    ["timed out but has a step", REAPED_WITH_STEP, WORKFLOW],
    ["timed out with skip if running on", REAPED_SKIP, SKIP_WORKFLOW],
  ])("does not start a run that %s", async (_name, executionId, workflowId) => {
    expect(
      await checkStoredRunStep({ ...IDS, executionId, workflowId })
    ).toEqual({ allowed: false, reason: "not_startable" });
  });

  it.each([
    ["closes a run that has not started", UNCHECKED, WORKFLOW, "system_error"],
    ["leaves a run with a step", STARTED, WORKFLOW, "running"],
    ["leaves a finished run", FINISHED, WORKFLOW, "success"],
    ["leaves another workflow's run", RUNNING, "other", "running"],
  ])(
    "after a failed check %s",
    async (_name, executionId, workflowId, status) => {
      await closeUncheckedRunStep({ ...IDS, executionId, workflowId });
      const [row] = await testDb
        .select({ status: workflowExecutions.status })
        .from(workflowExecutions)
        .where(eq(workflowExecutions.id, executionId));
      expect(row.status).toBe(status);
    }
  );
});
