import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  rows: vi.fn(),
  reopened: vi.fn(),
  logSecurityEvent: vi.fn(),
  recordFinalized: vi.fn(),
}));

vi.mock("@/lib/errors/finalize-error", () => ({
  recordExecutionErrorFinalized: mocks.recordFinalized,
}));
vi.mock("@/lib/db", () => {
  const query = {
    from: () => query,
    innerJoin: () => query,
    where: () => query,
    limit: () => mocks.rows(),
  };
  const update = {
    set: () => update,
    where: () => update,
    returning: () => mocks.reopened(),
  };
  return { db: { select: () => query, update: () => update } };
});

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { INFRASTRUCTURE: "infrastructure" },
  logSecurityEvent: mocks.logSecurityEvent,
}));

import { WORKFLOW_EXECUTION_STATUSES } from "@/lib/errors/execution-status";
import { checkStoredRunStep } from "@/lib/workflow/executor/check-stored-run.step";

const IDS = {
  executionId: "exec-1",
  workflowId: "wf-1",
  organizationId: "org-1",
  createdBy: "user-1",
};

const ROW = {
  workflowId: "wf-1",
  status: "running",
  createdBy: "user-1",
  executionOrganizationId: "org-1" as string | null,
  workflowOrganizationId: "org-1" as string | null,
};

function stored(row: Partial<typeof ROW> | null): void {
  mocks.rows.mockResolvedValue(row ? [{ ...ROW, ...row }] : []);
}

beforeEach(() => {
  mocks.rows.mockReset();
  mocks.reopened.mockReset().mockResolvedValue([]);
  mocks.logSecurityEvent.mockReset();
});

describe("checkStoredRunStep", () => {
  it("allows a stored run and logs nothing", async () => {
    stored({});
    expect(await checkStoredRunStep(IDS)).toEqual({ allowed: true });
    expect(mocks.logSecurityEvent).not.toHaveBeenCalled();
  });

  it("starts only pending and running runs", async () => {
    const allowed: string[] = [];
    for (const status of WORKFLOW_EXECUTION_STATUSES) {
      stored({ status });
      const check = await checkStoredRunStep(IDS);
      if (check.allowed) {
        allowed.push(status);
      } else {
        expect(check.reason).toBe("not_startable");
      }
    }
    expect(allowed).toEqual(["pending", "running"]);
  });

  it.each([
    ["no stored run", null, "unknown_execution"],
    ["another workflow", { workflowId: "wf-2" }, "workflow_mismatch"],
    [
      "another organization",
      { executionOrganizationId: "org-2" },
      "organization_mismatch",
    ],
    ["another creator", { createdBy: "user-2" }, "creator_mismatch"],
  ])("refuses %s and raises an alert", async (_name, row, reason) => {
    stored(row);
    expect(await checkStoredRunStep(IDS)).toEqual({ allowed: false, reason });
    expect(mocks.logSecurityEvent).toHaveBeenCalledExactlyOnceWith(
      "workflow_run_refused",
      expect.objectContaining({ reason, executionId: "exec-1" }),
      expect.objectContaining({ level: "error" })
    );
  });

  it("starts a timed out run only if its row could be reopened", async () => {
    stored({ status: "system_error" });
    mocks.reopened.mockResolvedValue([{ id: "exec-1" }]);
    expect(await checkStoredRunStep(IDS)).toEqual({ allowed: true });

    mocks.reopened.mockResolvedValue([]);
    expect(await checkStoredRunStep(IDS)).toMatchObject({
      reason: "not_startable",
    });
  });

  it("allows a run that the same check has just reopened", async () => {
    stored({});
    mocks.rows.mockResolvedValueOnce([{ ...ROW, status: "system_error" }]);
    expect(await checkStoredRunStep(IDS)).toEqual({ allowed: true });
  });

  it("never reopens a row for a message that does not match it", async () => {
    stored({ status: "system_error", workflowId: "wf-2" });
    await checkStoredRunStep(IDS);
    expect(mocks.reopened).not.toHaveBeenCalled();
  });

  it("allows a message that names no creator", async () => {
    stored({});
    expect(await checkStoredRunStep({ ...IDS, createdBy: undefined })).toEqual({
      allowed: true,
    });
  });

  it("logs a run that already finished without raising an alert", async () => {
    stored({ status: "cancelled" });
    await checkStoredRunStep(IDS);
    expect(mocks.logSecurityEvent).toHaveBeenCalledExactlyOnceWith(
      "workflow_run_refused",
      expect.objectContaining({ rowStatus: "cancelled" }),
      undefined
    );
  });

  it("uses the workflow's organization for a row without its own", async () => {
    stored({ executionOrganizationId: null });
    expect(await checkStoredRunStep(IDS)).toEqual({ allowed: true });

    stored({ executionOrganizationId: null, workflowOrganizationId: "org-2" });
    expect(await checkStoredRunStep(IDS)).toMatchObject({ allowed: false });
  });

  it("matches a run without an organization only to a message without one", async () => {
    const noOrganization = {
      executionOrganizationId: null,
      workflowOrganizationId: null,
    };
    stored(noOrganization);
    expect(
      await checkStoredRunStep({ ...IDS, organizationId: undefined })
    ).toEqual({ allowed: true });
    expect(await checkStoredRunStep(IDS)).toMatchObject({ allowed: false });

    stored({});
    expect(
      await checkStoredRunStep({ ...IDS, organizationId: undefined })
    ).toMatchObject({ reason: "organization_mismatch" });
  });

  it.each([
    ["no execution id", { executionId: undefined }],
    ["an empty execution id", { executionId: "" }],
    ["no workflow id", { workflowId: undefined }],
    ["an execution id with a zero byte", { executionId: "exec\0" }],
    ["an execution id that is not text", { executionId: { a: 1 } }],
    ["an organization id that is not text", { organizationId: ["org-1"] }],
  ])("refuses %s without a query", async (_name, change) => {
    stored({});
    const ids = { ...IDS, ...change } as Parameters<
      typeof checkStoredRunStep
    >[0];
    expect(await checkStoredRunStep(ids)).toEqual({
      allowed: false,
      reason: "missing_ids",
    });
    expect(mocks.rows).not.toHaveBeenCalled();
    expect(mocks.logSecurityEvent).toHaveBeenCalledOnce();
  });

  it("shortens long ids in the log", async () => {
    stored(null);
    await checkStoredRunStep({ ...IDS, executionId: "x".repeat(5000) });
    const [, fields] = mocks.logSecurityEvent.mock.calls[0];
    expect(fields.executionId).toHaveLength(64);
  });

  it("asks again after a failed lookup, then gives up", async () => {
    mocks.rows.mockRejectedValueOnce(new Error("connection lost"));
    mocks.rows.mockResolvedValueOnce([ROW]);
    expect(await checkStoredRunStep(IDS)).toEqual({ allowed: true });

    mocks.rows.mockReset();
    mocks.rows.mockRejectedValue(new Error("connection lost"));
    await expect(checkStoredRunStep(IDS)).rejects.toThrow("connection lost");
    expect(mocks.rows).toHaveBeenCalledTimes(3);
  });
});
