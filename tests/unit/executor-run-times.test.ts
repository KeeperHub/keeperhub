import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/workflow/executor/check-stored-run.step", () => ({
  checkStoredRunStep: () => Promise.resolve({ allowed: true }),
  closeUncheckedRunStep: () => Promise.resolve(),
}));

const mocks = vi.hoisted(() => ({ triggerStep: vi.fn() }));

vi.mock("@/lib/step-registry", () => ({
  getStepImporter: () => undefined,
  getActionLabel: () => undefined,
}));
vi.mock("@/lib/workflow/nodes/trigger/step", () => ({
  triggerStep: mocks.triggerStep,
}));

import { executeWorkflow } from "@/lib/workflow/executor/executor.workflow";
import type { WorkflowEdge, WorkflowNode } from "@/lib/workflow/store";

const ENGINE_START = Date.parse("2026-01-10T12:00:00Z");
const STEP_MS = 4000;

const TRIGGER: WorkflowNode = {
  id: "trigger",
  type: "trigger",
  position: { x: 0, y: 0 },
  data: {
    label: "Trigger",
    type: "trigger",
    config: { triggerType: "Manual" },
  },
};

type TriggerInput = {
  _context?: { engineStartedAt?: number };
  _workflowComplete?: { status: string; startTime: number };
};

function calls(): TriggerInput[] {
  return mocks.triggerStep.mock.calls.map(([input]) => input as TriggerInput);
}

function action(id: string, actionType = "HTTP Request"): WorkflowNode {
  return {
    id,
    type: "action",
    position: { x: 0, y: 0 },
    data: {
      label: id,
      type: "action",
      config: { actionType, arraySource: "[1]" },
    },
  };
}

async function run(
  nodes: WorkflowNode[] = [TRIGGER],
  edges: WorkflowEdge[] = []
): Promise<void> {
  await executeWorkflow({
    nodes,
    edges,
    triggerInput: {},
    executionId: "exec-1",
    workflowId: "wf-1",
  });
}

describe("executeWorkflow: when the engine started", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: ENGINE_START, toFake: ["Date"] });
    mocks.triggerStep.mockReset();
    return () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    };
  });

  it("hands the start to the trigger step and to the end of the run", async () => {
    mocks.triggerStep.mockImplementation(() => {
      vi.setSystemTime(ENGINE_START + STEP_MS);
      return { success: true, data: {} };
    });
    await run();

    const [trigger, complete] = calls();
    expect(trigger._context?.engineStartedAt).toBe(ENGINE_START);
    expect(complete._workflowComplete?.startTime).toBe(ENGINE_START);
  });

  it("ends a run that broke with its real start, not the time it broke", async () => {
    mocks.triggerStep.mockResolvedValue({ success: true, data: {} });
    // Time passes between the start and the failure.
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      if (String(line).includes("Starting execution from trigger nodes")) {
        vi.setSystemTime(ENGINE_START + STEP_MS);
      }
    });
    // A loop inside a For Each body is refused after the start.
    await run(
      [TRIGGER, action("each", "For Each"), action("a"), action("b")],
      [
        { id: "e0", source: "trigger", target: "each" },
        { id: "e1", source: "each", target: "a", sourceHandle: "loop" },
        { id: "e2", source: "a", target: "b" },
        { id: "e3", source: "b", target: "a" },
      ]
    );

    expect(calls()).toHaveLength(1);
    expect(calls()[0]._workflowComplete).toMatchObject({
      status: "error",
      startTime: ENGINE_START,
    });
  });
});
