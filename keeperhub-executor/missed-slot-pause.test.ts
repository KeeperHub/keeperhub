import type { Message } from "@aws-sdk/client-sqs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Same light harness as process-message.test.ts, but the real processor runs up to the workflow load.
const h = vi.hoisted(() => ({
  sendMock: vi.fn(),
  loadWorkflow: vi.fn(),
  skippedSample: vi.fn(),
  switchesOff: new Set<string>(),
}));

vi.mock("server-only", () => ({}));
vi.mock("./in-process", () => ({ executeInProcess: vi.fn() }));
vi.mock("./k8s-job", () => ({ createWorkflowJob: vi.fn() }));
vi.mock("./api-execute", () => ({ executeViaApi: vi.fn() }));
vi.mock("./execution-mode", () => ({ resolveDispatchTarget: vi.fn() }));
vi.mock("./billing-guard", () => ({ checkExecutionLimitForExecutor: vi.fn() }));
vi.mock("./feature-guard", () => ({
  checkWorkflowFeaturesForExecutor: vi.fn(),
}));
vi.mock("@aws-sdk/client-sqs", () => ({
  SQSClient: class {
    send = h.sendMock;
  },
  DeleteMessageCommand: class {},
  ReceiveMessageCommand: class {},
}));
vi.mock("../lib/platform-switches", () => ({
  isSwitchedOff: async (name: string) => h.switchesOff.has(name),
}));
vi.mock("../lib/workflow/load-for-execution", () => ({
  loadWorkflowForExecution: h.loadWorkflow,
}));
vi.mock("./lib/terminal-counters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/terminal-counters")>()),
  recordSkippedSample: h.skippedSample,
}));
vi.mock("./lib/db-helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/db-helpers")>()),
  discardPhantomRow: vi.fn(),
}));

import { missedSlotRunPaused, processMessage } from "./index";
import type { ExecutorMessage } from "./types";

const TRIGGER = {
  blockNumber: 10,
  blockHash: "0xb",
  blockTimestamp: 1,
  parentHash: "0xa",
};

function block(
  fields: { executionId?: string; missedSlot?: boolean } = {}
): ExecutorMessage {
  return {
    triggerType: "block",
    workflowId: "wf1",
    userId: "u1",
    ...(fields.executionId && { executionId: fields.executionId }),
    triggerData: {
      ...TRIGGER,
      ...(fields.missedSlot !== undefined && { missedSlot: fields.missedSlot }),
    },
  };
}

function message(body: unknown): Message {
  return { Body: JSON.stringify(body), ReceiptHandle: "rh-1" } as Message;
}

beforeEach(() => {
  h.sendMock.mockReset();
  h.loadWorkflow.mockReset();
  h.loadWorkflow.mockResolvedValue({ status: "not_found" });
  h.skippedSample.mockReset();
  h.switchesOff = new Set();
});

describe("missed-slot runs paused by an operator, on the dispatcher's id-less fallback", () => {
  it("refuses only an id-less missed-slot block run, and only while the switch is off", async () => {
    h.switchesOff.add("missed_slot_runs");
    expect(await missedSlotRunPaused(block({ missedSlot: true }))).toBe(true);
    // A phantom row exists: the platform already answered for it.
    expect(
      await missedSlotRunPaused(block({ missedSlot: true, executionId: "e1" }))
    ).toBe(false);
    expect(await missedSlotRunPaused(block({ missedSlot: false }))).toBe(false);
    expect(await missedSlotRunPaused(block())).toBe(false);
    h.switchesOff = new Set(["bundle_send"]);
    expect(await missedSlotRunPaused(block({ missedSlot: true }))).toBe(false);
  });

  it("drops the run before the workflow is loaded, counts it, and deletes the message", async () => {
    h.switchesOff.add("missed_slot_runs");
    await processMessage(message(block({ missedSlot: true })));
    expect(h.loadWorkflow).not.toHaveBeenCalled();
    expect(h.skippedSample).toHaveBeenCalledWith(expect.anything(), {
      workflowId: "wf1",
      reason: "platform_paused",
    });
    expect(h.sendMock).toHaveBeenCalledTimes(1);
  });

  it("runs on as before while the switch is on", async () => {
    await processMessage(message(block({ missedSlot: true })));
    expect(h.loadWorkflow).toHaveBeenCalledTimes(1);
    expect(h.skippedSample).not.toHaveBeenCalled();
  });
});
