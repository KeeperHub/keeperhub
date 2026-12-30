import type { Message } from "@aws-sdk/client-sqs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The real processor, from the message to the hand-off; row writes are mocked.
const h = vi.hoisted(() => ({
  switchesOff: new Set<string>(),
  target: "k8s-job",
  createJob: vi.fn(),
  inProcess: vi.fn(),
  claimPhantom: vi.fn(),
  claimPending: vi.fn(),
  insertRun: vi.fn(),
  updateRun: vi.fn(),
  warmStart: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("drizzle-orm/postgres-js", () => ({
  drizzle: () => ({
    insert: () => ({ values: h.insertRun }),
    update: () => ({
      set: (fields: unknown) => {
        h.updateRun(fields);
        return { where: () => Promise.resolve() };
      },
    }),
  }),
}));
vi.mock("./low-latency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./low-latency")>()),
  tryWarmStart: h.warmStart,
}));
vi.mock("./in-process", () => ({ executeInProcess: h.inProcess }));
vi.mock("./k8s-job", () => ({ createWorkflowJob: h.createJob }));
vi.mock("./api-execute", () => ({ executeViaApi: vi.fn() }));
vi.mock("./execution-mode", () => ({ resolveDispatchTarget: () => h.target }));
vi.mock("./billing-guard", () => ({
  checkExecutionLimitForExecutor: async () => ({ allowed: true }),
}));
vi.mock("./feature-guard", () => ({
  checkWorkflowFeaturesForExecutor: async () => ({
    allowed: true,
    plan: "free",
  }),
}));
vi.mock("@aws-sdk/client-sqs", () => ({
  SQSClient: class {
    send = vi.fn();
  },
  DeleteMessageCommand: class {},
  ReceiveMessageCommand: class {},
}));
vi.mock("../lib/platform-switches", () => ({
  isSwitchedOff: async (name: string) => h.switchesOff.has(name),
}));
vi.mock("../lib/workflow/concurrency", () => ({
  checkConcurrencyLimit: async () => ({ allowed: true }),
}));
vi.mock("../lib/workflow/load-for-execution", () => ({
  loadWorkflowForExecution: async () => ({
    status: "ok",
    workflow: {
      id: "wf1",
      userId: "u1",
      organizationId: "o1",
      nodes: [
        {
          id: "t",
          data: {
            type: "trigger",
            config: { triggerType: "Block", executionPriority: "low-latency" },
          },
        },
      ],
      edges: [],
    },
  }),
}));
vi.mock("./lib/db-helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/db-helpers")>()),
  claimPhantomForExecution: h.claimPhantom,
  claimPendingForExecution: h.claimPending,
  failExecutionAsSystemError: async () => false,
}));

import { processMessage } from "./index";

const seconds = Math.floor(Date.now() / 1000) - 20;
const BLOCK = {
  triggerType: "block",
  workflowId: "wf1",
  userId: "u1",
  executionId: "e1",
  triggerData: {
    blockNumber: 10,
    blockHash: "0xb",
    blockTimestamp: seconds,
    parentHash: "0xa",
  },
};
const MANUAL = {
  triggerType: "manual",
  workflowId: "wf1",
  userId: "u1",
  executionId: "e2",
  input: {},
};

const send = (body: unknown): Promise<void> =>
  processMessage({
    Body: JSON.stringify(body),
    ReceiptHandle: "rh-1",
  } as Message);

describe("run times, from the message to the runner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.switchesOff.clear();
    h.target = "k8s-job";
    h.claimPhantom.mockResolvedValue("claimed");
    h.claimPending.mockResolvedValue("claimed");
    h.warmStart.mockResolvedValue(undefined);
    h.insertRun.mockResolvedValue(undefined);
    h.createJob.mockResolvedValue({ metadata: { name: "job" } });
  });

  it("claims a block run with its times, and tells the Job how it starts", async () => {
    await send(BLOCK);
    expect(h.claimPhantom.mock.calls[0][4]).toEqual({
      claim: {
        sourceAt: new Date(seconds * 1000),
        receivedAt: expect.any(Number),
      },
      lowLatencySetting: true,
    });
    expect(h.createJob.mock.calls[0][0].start).toEqual({
      type: "standard",
      // No warm pool runs in this process.
      fallbackReason: "unavailable",
    });
  });

  it.each([
    ["miss", "none_free"],
    ["org_limited", "org_limited"],
  ])("tells the Job why the pool gave no runner: %s", async (result, reason) => {
    h.warmStart.mockResolvedValue(result);
    await send(BLOCK);
    expect(h.createJob.mock.calls[0][0].start).toEqual({
      type: "standard",
      fallbackReason: reason,
    });
  });

  it("keeps the start and its reason when the Job cannot be created", async () => {
    h.warmStart.mockResolvedValue("miss");
    h.createJob.mockRejectedValue(new Error("no quota"));
    await send(BLOCK).catch(() => undefined);
    expect(h.updateRun).toHaveBeenCalledTimes(1);
    expect(h.updateRun.mock.calls[0][0]).toMatchObject({
      status: "system_error",
      errorCode: "P-0002",
      errorType: "system",
      errorCategory: "infrastructure",
      error: "Failed to create job: no quota",
      startType: "standard",
      startFallbackReason: "none_free",
    });

    h.switchesOff.add("run_times");
    await send(BLOCK).catch(() => undefined);
    expect(h.updateRun.mock.calls[1][0]).not.toHaveProperty("startType");
  });

  it("tells a warm runner how the run starts, and makes no Job", async () => {
    h.warmStart.mockResolvedValue("claimed");
    await send(BLOCK);
    expect(h.warmStart.mock.calls[0][0].assignment.start).toEqual({
      type: "low-latency",
      fallbackReason: null,
    });
    expect(h.createJob).not.toHaveBeenCalled();
  });

  it("records the times of a run that has no row yet", async () => {
    const { executionId: _none, ...idless } = BLOCK;
    await send(idless);
    expect(h.insertRun.mock.calls[0][0]).toMatchObject({
      status: "pending",
      sourceAt: expect.anything(),
      pickedUpAt: expect.anything(),
      lowLatencySetting: true,
    });

    h.switchesOff.add("run_times");
    await send(idless);
    const off = h.insertRun.mock.calls[1][0];
    expect(off.sourceAt).toBeUndefined();
    expect(off.pickedUpAt).toBeUndefined();
  });

  it("starts a run whose source time is bad, with and without a run id", async () => {
    const { executionId: _none, ...idless } = BLOCK;
    const bad = {
      triggerType: "event",
      triggerData: {},
      sourceAt: { not: "a time" },
    };
    await send({ ...BLOCK, ...bad });
    await send({ ...idless, ...bad });
    expect(h.claimPhantom.mock.calls[0][4].claim.sourceAt).toBeNull();
    expect(h.insertRun.mock.calls[0][0].sourceAt).toBeNull();
    expect(h.createJob).toHaveBeenCalledTimes(2);
  });

  it("gives a manual run no source time and no reason", async () => {
    await send(MANUAL);
    expect(h.claimPending.mock.calls[0][2]).toMatchObject({ sourceAt: null });
    expect(h.createJob.mock.calls[0][0].start).toEqual({
      type: "standard",
      fallbackReason: null,
    });
  });

  it("says in-process for a run it executes itself", async () => {
    h.target = "in-process";
    await send(BLOCK);
    expect(h.inProcess.mock.calls[0][0].start).toEqual({
      type: "in-process",
      fallbackReason: null,
    });
  });

  it("records nothing while the switch is off, and still runs", async () => {
    h.switchesOff.add("run_times");
    await send(BLOCK);
    await send(MANUAL);
    expect(h.claimPhantom.mock.calls[0][4].claim).toBeNull();
    expect(h.claimPending.mock.calls[0][2]).toBeNull();
    expect(h.createJob).toHaveBeenCalledTimes(2);
    for (const [params] of h.createJob.mock.calls) {
      expect(params.start).toBeUndefined();
    }
  });
});
