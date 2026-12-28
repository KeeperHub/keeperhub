import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  checkStoredRunStep: vi.fn(),
  closeUncheckedRunStep: vi.fn(),
  triggerStep: vi.fn(),
  httpRequestStep: vi.fn(),
}));

vi.mock("@/lib/step-registry", () => ({
  getStepImporter: () => undefined,
  getActionLabel: () => undefined,
}));
vi.mock("@/lib/workflow/executor/check-stored-run.step", () => ({
  checkStoredRunStep: mocks.checkStoredRunStep,
  closeUncheckedRunStep: mocks.closeUncheckedRunStep,
}));
vi.mock("@/lib/workflow/nodes/trigger/step", () => ({
  triggerStep: mocks.triggerStep,
}));
vi.mock("@/lib/workflow/nodes/http-request/step", () => ({
  httpRequestStep: mocks.httpRequestStep,
}));

import { executeWorkflow } from "@/lib/workflow/executor/executor.workflow";
import type { WorkflowNode } from "@/lib/workflow/store";

const IDS = {
  executionId: "exec-1",
  workflowId: "wf-1",
  organizationId: "org-1",
  createdBy: "user-1",
};

function run(triggerEnabled = true) {
  const nodes: WorkflowNode[] = [
    {
      id: "trigger",
      type: "trigger",
      position: { x: 0, y: 0 },
      data: {
        label: "Trigger",
        type: "trigger",
        enabled: triggerEnabled,
        config: { triggerType: "Manual" },
      },
    },
    {
      id: "call",
      type: "action",
      position: { x: 0, y: 0 },
      data: {
        label: "Call",
        type: "action",
        config: {
          actionType: "HTTP Request",
          endpoint: "https://example.com",
          httpMethod: "GET",
        },
      },
    },
  ];
  return executeWorkflow({
    ...IDS,
    nodes,
    edges: [{ id: "e1", source: "trigger", target: "call" }],
    triggerInput: {},
  });
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) {
    mock.mockReset();
  }
  mocks.checkStoredRunStep.mockResolvedValue({ allowed: true });
  mocks.triggerStep.mockResolvedValue({ success: true, data: {} });
  mocks.httpRequestStep.mockResolvedValue({ success: true, data: {} });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function expectNoNodeRan(): void {
  expect(mocks.triggerStep).not.toHaveBeenCalled();
  expect(mocks.httpRequestStep).not.toHaveBeenCalled();
}

describe("executeWorkflow: the stored run check", () => {
  it("checks the ids of the message once, before the first node", async () => {
    const result = await run();

    expect(result.success).toBe(true);
    expect(mocks.checkStoredRunStep).toHaveBeenCalledExactlyOnceWith(IDS);
    expect(mocks.checkStoredRunStep).toHaveBeenCalledBefore(mocks.triggerStep);
    expect(mocks.httpRequestStep).toHaveBeenCalledOnce();
  });

  it.each([
    ["an enabled", true],
    ["a disabled", false],
  ])(
    "calls no other step for a refused run with %s trigger",
    async (_name, enabled) => {
      mocks.checkStoredRunStep.mockResolvedValue({
        allowed: false,
        reason: "unknown_execution",
      });

      expect(await run(enabled)).toEqual({
        success: false,
        results: {},
        outputs: {},
        refused: "unknown_execution",
      });
      expectNoNodeRan();
      expect(mocks.closeUncheckedRunStep).not.toHaveBeenCalled();
    }
  );

  it("runs no node and closes the row when the check itself fails", async () => {
    mocks.checkStoredRunStep.mockRejectedValue(new Error("connection lost"));

    await expect(run()).rejects.toThrow("connection lost");
    expect(mocks.closeUncheckedRunStep).toHaveBeenCalledExactlyOnceWith(IDS);
    expectNoNodeRan();
  });

  it("reports the failed check even if the row cannot be closed", async () => {
    mocks.checkStoredRunStep.mockRejectedValue(new Error("connection lost"));
    mocks.closeUncheckedRunStep.mockRejectedValue(new Error("still down"));

    await expect(run()).rejects.toThrow("connection lost");
    expectNoNodeRan();
  });

  it.each([
    ["skips a run that began before the start date", 60_000, 0],
    ["checks a run that began after the start date", -60_000, 1],
  ])("%s", async (_name, offset, calls) => {
    const from = new Date(Date.now() + offset).toISOString();
    vi.stubEnv("WORKFLOW_STORED_RUN_CHECK_FROM", from);

    expect((await run()).success).toBe(true);
    expect(mocks.checkStoredRunStep).toHaveBeenCalledTimes(calls);
  });

  it.each(["", "soon"])("checks when the start date is '%s'", async (value) => {
    vi.stubEnv("WORKFLOW_STORED_RUN_CHECK_FROM", value);
    await run();
    expect(mocks.checkStoredRunStep).toHaveBeenCalledOnce();
  });
});
