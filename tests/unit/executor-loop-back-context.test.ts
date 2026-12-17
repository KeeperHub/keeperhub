import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// This file is about the executor's own behaviour, not about policy. The node
// checkpoint refuses a run with no organization, so stub it to a pass.
vi.mock("@/lib/workflow/executor/policy-check.step", () => ({
  policyCheckStep: vi.fn(() =>
    Promise.resolve({ blocked: false, message: "" })
  ),
  policySettleStep: vi.fn(() => Promise.resolve(undefined)),
}));

const mocks = vi.hoisted(() => ({
  triggerStep: vi.fn(),
  writeContractStep: vi.fn(),
  conditionStep: vi.fn(),
  // Runs inside a join node's merge await; unset passes straight through.
  duringMerge: undefined as undefined | (() => Promise<void>),
}));

// A join's merge is the await between its dispatch and its step context.
vi.mock("@/lib/workflow/executor/convergence-tracker-merge", () => ({
  mergeFromAuthority: async ({ outputs }: { outputs: unknown }) => {
    await mocks.duringMerge?.();
    return outputs;
  },
}));

// Only Write Contract resolves, to a stub that records the context it is handed.
vi.mock("@/lib/step-registry", () => ({
  getStepImporter: (actionType: string) =>
    actionType === "web3/write-contract"
      ? {
          importer: () =>
            Promise.resolve({ writeContractStep: mocks.writeContractStep }),
          stepFunction: "writeContractStep",
        }
      : undefined,
  getActionLabel: () => undefined,
}));

vi.mock("@/lib/workflow/nodes/trigger/step", () => ({
  triggerStep: mocks.triggerStep,
}));

// A Condition that answers what the test scripts, whatever its expression.
vi.mock("@/lib/workflow/nodes/condition/step", () => ({
  conditionStep: mocks.conditionStep,
}));

import { executeWorkflow } from "@/lib/workflow/executor/executor.workflow";
import type { WorkflowNode } from "@/lib/workflow/store";

function write(id: string, label: string): WorkflowNode {
  return {
    id,
    type: "action",
    position: { x: 0, y: 0 },
    data: {
      label,
      type: "action",
      config: { actionType: "web3/write-contract" },
    },
  };
}

function condition(id: string, label: string): WorkflowNode {
  return {
    id,
    type: "action",
    position: { x: 0, y: 0 },
    data: {
      label,
      type: "action",
      config: { actionType: "Condition", condition: "true" },
    },
  };
}

function forEachNode(id: string, arraySource: string): WorkflowNode {
  return {
    id,
    type: "action",
    position: { x: 0, y: 0 },
    data: {
      label: id,
      type: "action",
      config: { actionType: "For Each", arraySource },
    },
  };
}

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

/** Each write step call's node id and loop-back pass (unset is 0), in call order. */
function passes(): [string, number][] {
  return mocks.writeContractStep.mock.calls.map(([input]) => {
    const context = (input as { _context: Record<string, unknown> })._context;
    return [String(context.nodeId), Number(context.loopPass ?? 0)];
  });
}

/** Condition answers in call order; the last one repeats. */
function conditionAnswers(...answers: boolean[]): void {
  let calls = 0;
  mocks.conditionStep.mockImplementation(() => {
    const answer = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    return { condition: answer };
  });
}

// Poll until ready, then send: trigger -> before -> check -> ready?; true -> send; false -> wait -> back to check.
const POLL_THEN_SEND = {
  nodes: [
    TRIGGER,
    write("before", "Before"),
    write("check", "Check price"),
    condition("ready", "Ready?"),
    write("wait", "Wait"),
    write("send", "Send"),
  ],
  edges: [
    { id: "e1", source: "trigger", target: "before" },
    { id: "e2", source: "before", target: "check" },
    { id: "e3", source: "check", target: "ready" },
    { id: "e4", source: "ready", target: "send", sourceHandle: "true" },
    { id: "e5", source: "ready", target: "wait", sourceHandle: "false" },
    { id: "e6", source: "wait", target: "check" },
  ],
};

describe("executeWorkflow: the loop-back pass in the step context", () => {
  beforeEach(() => {
    mocks.triggerStep.mockReset();
    mocks.writeContractStep.mockReset();
    mocks.conditionStep.mockReset();
    mocks.triggerStep.mockImplementation(
      (input: { triggerData?: unknown }) => ({
        success: true,
        data: input.triggerData ?? {},
      })
    );
    mocks.writeContractStep.mockImplementation(() => ({ success: true }));
    mocks.duringMerge = undefined;
  });

  it("a step on the cycle gets pass 0, then 1 and 2; a step before the loop 0; a step after the exit the count when it runs", async () => {
    // Not ready twice, then ready: two loop backs before the send.
    conditionAnswers(false, false, true);
    await executeWorkflow({
      ...POLL_THEN_SEND,
      triggerInput: {},
      executionId: "exec-poll-then-send",
      workflowId: "wf-1",
    });

    const seen = passes();
    expect(seen.filter(([id]) => id === "before")).toEqual([["before", 0]]);
    expect(seen.filter(([id]) => id === "check")).toEqual([
      ["check", 0],
      ["check", 1],
      ["check", 2],
    ]);
    expect(seen.filter(([id]) => id === "wait")).toEqual([
      ["wait", 0],
      ["wait", 1],
    ]);
    // The send step runs once, after the exit, on the pass the loop reached.
    expect(seen.filter(([id]) => id === "send")).toEqual([["send", 2]]);
  });

  it("leaves the pass unset on a run without a loop back, so its step keys are unchanged", async () => {
    conditionAnswers(true);
    await executeWorkflow({
      ...POLL_THEN_SEND,
      triggerInput: {},
      executionId: "exec-no-loop-back",
      workflowId: "wf-1",
    });

    for (const [input] of mocks.writeContractStep.mock.calls) {
      const context = (input as { _context: Record<string, unknown> })._context;
      expect(context).not.toHaveProperty("loopPass");
    }
    expect(passes().map(([id]) => id)).toContain("send");
  });

  it("deterministic across runs", async () => {
    const run = async (): Promise<[string, number][]> => {
      mocks.writeContractStep.mockClear();
      conditionAnswers(false, false, true);
      await executeWorkflow({
        ...POLL_THEN_SEND,
        triggerInput: {},
        executionId: "exec-replayed",
        workflowId: "wf-1",
      });
      return passes();
    };
    const first = await run();
    expect(await run()).toEqual(first);
  });

  it("a For Each body inside the loop carries both its iteration and the pass", async () => {
    const forEach = forEachNode("fe", "[1, 2]");
    conditionAnswers(false, true);
    await executeWorkflow({
      nodes: [
        TRIGGER,
        write("check", "Check price"),
        forEach,
        write("body", "Body"),
        condition("done", "Done?"),
      ],
      edges: [
        { id: "e1", source: "trigger", target: "check" },
        { id: "e2", source: "check", target: "fe" },
        { id: "e3", source: "fe", target: "body", sourceHandle: "loop" },
        { id: "e4", source: "fe", target: "done", sourceHandle: "done" },
        { id: "e5", source: "done", target: "check", sourceHandle: "false" },
      ],
      triggerInput: {},
      executionId: "exec-loop-back-for-each",
      workflowId: "wf-1",
    });

    const body = mocks.writeContractStep.mock.calls
      .map(
        ([input]) => (input as { _context: Record<string, unknown> })._context
      )
      .filter((context) => context.nodeId === "body")
      .map((context) => [context.iterationIndex, context.loopPass ?? 0]);
    expect(body).toHaveLength(4);
    expect(body).toEqual(
      expect.arrayContaining([
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ])
    );
  });
  it("a nested For Each inside the loop gives its inner body pass 1 on the second time round", async () => {
    conditionAnswers(false, true);
    await executeWorkflow({
      nodes: [
        TRIGGER,
        write("check", "Check price"),
        forEachNode("outer", "[1, 2]"),
        forEachNode("inner", "[1, 2]"),
        write("body", "Body"),
        condition("done", "Done?"),
      ],
      edges: [
        { id: "e1", source: "trigger", target: "check" },
        { id: "e2", source: "check", target: "outer" },
        { id: "e3", source: "outer", target: "inner", sourceHandle: "loop" },
        { id: "e4", source: "inner", target: "body", sourceHandle: "loop" },
        { id: "e5", source: "outer", target: "done", sourceHandle: "done" },
        { id: "e6", source: "done", target: "check", sourceHandle: "false" },
      ],
      triggerInput: {},
      executionId: "exec-loop-back-nested-for-each",
      workflowId: "wf-1",
    });

    const body = passes().filter(([id]) => id === "body");
    // Two outer by two inner iterations, on each pass.
    expect(body.filter(([, pass]) => pass === 0)).toHaveLength(4);
    expect(body.filter(([, pass]) => pass === 1)).toHaveLength(4);
  });

  it("a join keeps the pass it had at dispatch while a parallel loop admits a traversal during its merge", async () => {
    let joinWaiting: () => void = () => undefined;
    const joinStarted = new Promise<void>((resolve) => {
      joinWaiting = resolve;
    });
    let loopBackDone: () => void = () => undefined;
    const loopAdmitted = new Promise<void>((resolve) => {
      loopBackDone = resolve;
    });
    mocks.duringMerge = async () => {
      joinWaiting();
      await loopAdmitted;
    };
    let calls = 0;
    // The loop backs only once the join waits in its merge; its second check runs on pass 1.
    mocks.conditionStep.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await joinStarted;
        return { condition: false };
      }
      loopBackDone();
      return { condition: true };
    });
    await executeWorkflow({
      nodes: [
        TRIGGER,
        write("left", "Left"),
        write("right", "Right"),
        write("join", "Join"),
        write("check", "Check price"),
        condition("ready", "Ready?"),
        write("wait", "Wait"),
      ],
      edges: [
        { id: "e1", source: "trigger", target: "left" },
        { id: "e2", source: "trigger", target: "right" },
        { id: "e3", source: "left", target: "join" },
        { id: "e4", source: "right", target: "join" },
        { id: "e5", source: "trigger", target: "check" },
        { id: "e6", source: "check", target: "ready" },
        { id: "e7", source: "ready", target: "wait", sourceHandle: "false" },
        { id: "e8", source: "wait", target: "check" },
      ],
      triggerInput: {},
      executionId: "exec-join-during-loop",
      workflowId: "wf-1",
    });

    const seen = passes();
    expect(seen.filter(([id]) => id === "check")).toEqual([
      ["check", 0],
      ["check", 1],
    ]);
    expect(seen.filter(([id]) => id === "join")).toEqual([["join", 0]]);
  });

  it("a For Each at a join gives its body the pass read before its merge, while a parallel loop admits a traversal", async () => {
    let joinWaiting: () => void = () => undefined;
    const joinStarted = new Promise<void>((resolve) => {
      joinWaiting = resolve;
    });
    let loopBackDone: () => void = () => undefined;
    const loopAdmitted = new Promise<void>((resolve) => {
      loopBackDone = resolve;
    });
    mocks.duringMerge = async () => {
      joinWaiting();
      await loopAdmitted;
    };
    let calls = 0;
    mocks.conditionStep.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await joinStarted;
        return { condition: false };
      }
      loopBackDone();
      return { condition: true };
    });
    await executeWorkflow({
      nodes: [
        TRIGGER,
        write("left", "Left"),
        write("right", "Right"),
        forEachNode("fe", "[1, 2]"),
        write("body", "Body"),
        write("check", "Check price"),
        condition("ready", "Ready?"),
        write("wait", "Wait"),
      ],
      edges: [
        { id: "e1", source: "trigger", target: "left" },
        { id: "e2", source: "trigger", target: "right" },
        { id: "e3", source: "left", target: "fe" },
        { id: "e4", source: "right", target: "fe" },
        { id: "e5", source: "fe", target: "body", sourceHandle: "loop" },
        { id: "e6", source: "trigger", target: "check" },
        { id: "e7", source: "check", target: "ready" },
        { id: "e8", source: "ready", target: "wait", sourceHandle: "false" },
        { id: "e9", source: "wait", target: "check" },
      ],
      triggerInput: {},
      executionId: "exec-for-each-join-during-loop",
      workflowId: "wf-1",
    });

    const seen = passes();
    expect(seen.filter(([id]) => id === "check")).toEqual([
      ["check", 0],
      ["check", 1],
    ]);
    expect(seen.filter(([id]) => id === "body")).toEqual([
      ["body", 0],
      ["body", 0],
    ]);
  });
});
