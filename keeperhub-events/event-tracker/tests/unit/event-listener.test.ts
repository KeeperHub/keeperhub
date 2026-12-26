import type { SQSClient } from "@aws-sdk/client-sqs";
import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearInterfaceCache,
  getInterface,
} from "../../src/chains/interface-cache";
import type {
  ChainProviderManager,
  SubscribeOptions,
  Unsubscribe,
} from "../../src/chains/provider-manager";
import type { AbiEvent } from "../../src/chains/validation";
import type { DedupStore } from "../../src/listener/dedup";
import {
  EventListener,
  type EventListenerOptions,
} from "../../src/listener/event-listener";
import { TokenBucketPacer } from "../../src/listener/pacer";

// KEEP-693: stub the phantom helpers so the listener does not call the internal
// API. Default (no id) keeps existing SQS-path tests on the id-less path.
const { createPhantomExecution, failPhantomExecution } = vi.hoisted(() => ({
  createPhantomExecution: vi.fn(),
  failPhantomExecution: vi.fn(),
}));
vi.mock("../../lib/phantom", () => ({
  createPhantomExecution,
  failPhantomExecution,
}));

// Minimal ABI fixture: a single `Emitted(address indexed sender, uint256 value)`
// matching the Phase 0 E2E fixture contract so unit and integration tests
// share a mental model.
const RAW_EVENTS_ABI: AbiEvent[] = [
  {
    type: "event",
    name: "Emitted",
    inputs: [
      { name: "sender", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
];

const EVENTS_ABI_STRINGS = [
  "event Emitted(address indexed sender, uint256 value)",
];

const WORKFLOW_ID = "wf-abc";
const USER_ID = "user-1";
const CONTRACT_ADDRESS = "0x1111111111111111111111111111111111111111";
const SENDER = "0x2222222222222222222222222222222222222222";
const SQS_QUEUE_URL = "https://sqs.test/queue";

interface MockProviderManager {
  manager: ChainProviderManager;
  subscribeToLogs: ReturnType<typeof vi.fn>;
  capturedHandler: ((log: ethers.Log) => Promise<void> | void) | null;
  unsubscribe: ReturnType<typeof vi.fn>;
}

function makeProviderManagerMock(): MockProviderManager {
  const unsubscribe: Unsubscribe = vi.fn();
  let capturedHandler: ((log: ethers.Log) => Promise<void> | void) | null =
    null;
  const subscribeToLogs = vi.fn(async (opts: SubscribeOptions) => {
    capturedHandler = opts.handler;
    return unsubscribe;
  });
  const manager = {
    subscribeToLogs,
  } as unknown as ChainProviderManager;
  return {
    manager,
    subscribeToLogs,
    get capturedHandler() {
      return capturedHandler;
    },
    set capturedHandler(fn) {
      capturedHandler = fn;
    },
    unsubscribe: unsubscribe as ReturnType<typeof vi.fn>,
  };
}

function makeDedupMock(): DedupStore & {
  isProcessed: ReturnType<typeof vi.fn>;
  markProcessed: ReturnType<typeof vi.fn>;
} {
  return {
    isProcessed: vi.fn(async () => false),
    markProcessed: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
  } as DedupStore & {
    isProcessed: ReturnType<typeof vi.fn>;
    markProcessed: ReturnType<typeof vi.fn>;
  };
}

function makeSqsMock(): SQSClient & { send: ReturnType<typeof vi.fn> } {
  return {
    send: vi.fn(async () => ({ MessageId: "msg-1" })),
  } as unknown as SQSClient & { send: ReturnType<typeof vi.fn> };
}

function buildOptions(
  overrides: Partial<EventListenerOptions> = {},
): EventListenerOptions {
  const providerMock = makeProviderManagerMock();
  return {
    workflowId: WORKFLOW_ID,
    userId: USER_ID,
    workflowName: "Unit Test",
    chainId: 31_337,
    wssUrl: "ws://localhost:8546",
    contractAddress: CONTRACT_ADDRESS,
    eventName: "Emitted",
    eventsAbiStrings: EVENTS_ABI_STRINGS,
    rawEventsAbi: RAW_EVENTS_ABI,
    sqs: makeSqsMock(),
    sqsQueueUrl: SQS_QUEUE_URL,
    dedup: makeDedupMock(),
    providerManager: providerMock.manager,
    jitterMs: 0,
    ...overrides,
  };
}

function makeLog(params: {
  txHash: string;
  sender: string;
  value: bigint;
}): ethers.Log {
  const iface = getInterface(EVENTS_ABI_STRINGS);
  const { topics, data } = iface.encodeEventLog("Emitted", [
    params.sender,
    params.value,
  ]);
  // Cast via unknown because ethers.Log has getters on a real Log instance
  // that we don't need here; the EventListener only reads topics/data and
  // metadata fields.
  return {
    topics,
    data,
    address: CONTRACT_ADDRESS,
    blockNumber: 100,
    blockHash:
      "0x3333333333333333333333333333333333333333333333333333333333333333",
    transactionHash: params.txHash,
    transactionIndex: 0,
    index: 0,
  } as unknown as ethers.Log;
}

describe("EventListener", () => {
  beforeEach(() => {
    clearInterfaceCache();
    createPhantomExecution.mockReset();
    createPhantomExecution.mockResolvedValue({ alreadyExisted: false });
    failPhantomExecution.mockReset();
  });

  describe("lifecycle", () => {
    it("subscribes with the correct (chain, address, topic0) on start", async () => {
      const providerMock = makeProviderManagerMock();
      const listener = new EventListener(
        buildOptions({ providerManager: providerMock.manager }),
      );
      await listener.start();

      expect(providerMock.subscribeToLogs).toHaveBeenCalledTimes(1);
      const call = providerMock.subscribeToLogs.mock
        .calls[0][0] as SubscribeOptions;
      expect(call.chainId).toBe(31_337);
      expect(call.address).toBe(CONTRACT_ADDRESS);

      const iface = getInterface(EVENTS_ABI_STRINGS);
      const expectedTopic = iface.getEvent("Emitted")?.topicHash;
      expect(call.topic0).toBe(expectedTopic);
      expect(listener.isStarted()).toBe(true);
    });

    it("start is idempotent", async () => {
      const providerMock = makeProviderManagerMock();
      const listener = new EventListener(
        buildOptions({ providerManager: providerMock.manager }),
      );
      await listener.start();
      await listener.start();
      expect(providerMock.subscribeToLogs).toHaveBeenCalledTimes(1);
    });

    it("stop calls the unsubscribe returned by subscribeToLogs", async () => {
      const providerMock = makeProviderManagerMock();
      const listener = new EventListener(
        buildOptions({ providerManager: providerMock.manager }),
      );
      await listener.start();
      listener.stop();
      expect(providerMock.unsubscribe).toHaveBeenCalledTimes(1);
      expect(listener.isStarted()).toBe(false);
    });

    it("stop without start is a no-op", () => {
      const providerMock = makeProviderManagerMock();
      const listener = new EventListener(
        buildOptions({ providerManager: providerMock.manager }),
      );
      listener.stop();
      expect(providerMock.unsubscribe).not.toHaveBeenCalled();
    });

    it("throws if the event name is not in the ABI", async () => {
      const listener = new EventListener(
        buildOptions({ eventName: "Missing" }),
      );
      await expect(listener.start()).rejects.toThrow(/Missing/);
    });
  });

  describe("log handling", () => {
    it("dedup miss -> mark + SQS send", async () => {
      const providerMock = makeProviderManagerMock();
      const dedup = makeDedupMock();
      const sqs = makeSqsMock();
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          dedup,
          sqs,
        }),
      );
      await listener.start();

      const log = makeLog({
        txHash:
          "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        sender: SENDER,
        value: 42n,
      });
      await providerMock.capturedHandler!(log);

      expect(dedup.isProcessed).toHaveBeenCalledWith(
        WORKFLOW_ID,
        log.transactionHash,
      );
      expect(dedup.markProcessed).toHaveBeenCalledWith(
        WORKFLOW_ID,
        log.transactionHash,
      );
      expect(sqs.send).toHaveBeenCalledTimes(1);
    });

    // KEEP-693: phantom pre-creation wiring. The dispatch key is per log
    // (workflow, chain, tx, log index), so two matching logs in one transaction
    // are two distinct runs.
    it("pre-creates a phantom keyed per log and carries its id on the event message", async () => {
      createPhantomExecution.mockResolvedValue({
        executionId: "exec_ph",
        alreadyExisted: false,
      });
      const providerMock = makeProviderManagerMock();
      const sqs = makeSqsMock();
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          dedup: makeDedupMock(),
          sqs,
        }),
      );
      await listener.start();

      const txHash = `0x${"a".repeat(64)}`;
      const seconds = Math.floor(Date.now() / 1000) - 12;
      const sourceAt = new Date(seconds * 1000).toISOString();
      await providerMock.capturedHandler!(
        Object.assign(makeLog({ txHash, sender: SENDER, value: 7n }), {
          blockTimestamp: `0x${seconds.toString(16)}`,
        }),
      );

      expect(createPhantomExecution).toHaveBeenCalledWith(
        WORKFLOW_ID,
        USER_ID,
        `event:${WORKFLOW_ID}:31337:${txHash}:0`,
        sourceAt,
      );
      const command = sqs.send.mock.calls[0][0] as {
        input: { MessageBody: string };
      };
      expect(JSON.parse(command.input.MessageBody)).toMatchObject({
        executionId: "exec_ph",
        sourceAt,
      });
    });

    // A replayed log whose Redis dedup entry was missed (or never written, when
    // the process died between the send and the mark) collides on the dispatch
    // key: the row was already enqueued once, so it must not be enqueued again.
    it("skips the enqueue when the dispatch key already exists (dedup)", async () => {
      createPhantomExecution.mockResolvedValue({
        executionId: "exec_existing",
        alreadyExisted: true,
      });
      const providerMock = makeProviderManagerMock();
      const sqs = makeSqsMock();
      const dedup = makeDedupMock();
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          dedup,
          sqs,
        }),
      );
      await listener.start();

      await providerMock.capturedHandler!(
        makeLog({
          txHash: `0x${"d".repeat(64)}`,
          sender: SENDER,
          value: 7n,
        }),
      );

      expect(sqs.send).not.toHaveBeenCalled();
      expect(failPhantomExecution).not.toHaveBeenCalled();
      // The event is settled, so it is marked like any delivered one.
      expect(dedup.markProcessed).toHaveBeenCalledTimes(1);
    });

    it("skips the enqueue entirely when the dispatch is refused", async () => {
      createPhantomExecution.mockResolvedValue({ refused: "execution_limit" });
      const providerMock = makeProviderManagerMock();
      const sqs = makeSqsMock();
      const dedup = makeDedupMock();
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          dedup,
          sqs,
        }),
      );
      await listener.start();

      await providerMock.capturedHandler!(
        makeLog({
          txHash: `0x${"c".repeat(64)}`,
          sender: SENDER,
          value: 7n,
        }),
      );

      expect(sqs.send).not.toHaveBeenCalled();
      expect(failPhantomExecution).not.toHaveBeenCalled();
      // A refusal is settled, so the event is marked: leaving it unmarked
      // only buys another admission round-trip on the next reconnect.
      expect(dedup.markProcessed).toHaveBeenCalledTimes(1);
    });

    it("marks the phantom failed with ES-0001 when the enqueue fails", async () => {
      createPhantomExecution.mockResolvedValue({
        executionId: "exec_ph",
        alreadyExisted: false,
      });
      const providerMock = makeProviderManagerMock();
      const sqs = makeSqsMock();
      sqs.send.mockRejectedValueOnce(new Error("SQS down"));
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          dedup: makeDedupMock(),
          sqs,
        }),
      );
      await listener.start();

      await providerMock.capturedHandler!(
        makeLog({
          txHash: `0x${"b".repeat(64)}`,
          sender: SENDER,
          value: 7n,
        }),
      );

      expect(failPhantomExecution).toHaveBeenCalledWith(
        "exec_ph",
        "ES-0001",
        expect.stringContaining("SQS down"),
      );
    });

    it("dedup hit -> skip SQS", async () => {
      const providerMock = makeProviderManagerMock();
      const dedup = makeDedupMock();
      dedup.isProcessed.mockResolvedValue(true);
      const sqs = makeSqsMock();
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          dedup,
          sqs,
        }),
      );
      await listener.start();
      await providerMock.capturedHandler!(
        makeLog({
          txHash:
            "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          sender: SENDER,
          value: 1n,
        }),
      );
      expect(dedup.markProcessed).not.toHaveBeenCalled();
      expect(sqs.send).not.toHaveBeenCalled();
    });

    it("dedup isProcessed failure -> still forwards to SQS (best-effort)", async () => {
      // The dedup read failing must not drop the event. Downstream is the
      // idempotency authority, so a duplicate is acceptable; a lost event
      // is not.
      const providerMock = makeProviderManagerMock();
      const dedup = makeDedupMock();
      dedup.isProcessed.mockRejectedValue(new Error("redis down"));
      const sqs = makeSqsMock();
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          dedup,
          sqs,
        }),
      );
      await listener.start();

      await expect(
        providerMock.capturedHandler!(
          makeLog({
            txHash:
              "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            sender: SENDER,
            value: 1n,
          }),
        ),
      ).resolves.toBeUndefined();
      expect(sqs.send).toHaveBeenCalledTimes(1);
    });

    it("uses the shared pacer (lone event forwards immediately) instead of jitter", async () => {
      const providerMock = makeProviderManagerMock();
      const sqs = makeSqsMock();
      // A fresh bucket is full, so the first take() does not wait: a lone
      // matched event on an idle chain must not pay the old fixed delay.
      const pacer = new TokenBucketPacer(1000);
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          sqs,
          pacer,
        }),
      );
      await listener.start();

      const started = Date.now();
      await providerMock.capturedHandler!(
        makeLog({
          txHash:
            "0x9999000000000000000000000000000000000000000000000000000000000000",
          sender: SENDER,
          value: 1n,
        }),
      );
      expect(sqs.send).toHaveBeenCalledTimes(1);
      // A full token bucket returns immediately (well under the old 0-10s
      // jitter cap).
      expect(Date.now() - started).toBeLessThan(200);
    });

    it("paces a burst through the shared pacer rather than a per-event sleep", async () => {
      const providerMock = makeProviderManagerMock();
      const sqs = makeSqsMock();
      // Slow drain rate so the pacing effect is measurable with real timers.
      const pacer = new TokenBucketPacer(10); // 1 token per 100ms
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          sqs,
          pacer,
        }),
      );
      await listener.start();

      // Drain the initial burst (capacity == drain rate == 10).
      const drain = async () => {
        for (let i = 0; i < 10; i++) {
          await providerMock.capturedHandler!(
            makeLog({
              txHash: `0x${"a".repeat(60)}${i.toString(16).padStart(4, "0")}`,
              sender: SENDER,
              value: 1n,
            }),
          );
        }
      };
      const started = Date.now();
      await drain();
      const burstElapsed = Date.now() - started;
      // First 10 = bucket capacity, no waiting expected.
      expect(burstElapsed).toBeLessThan(500);

      // Next event must wait for the drain rate (100ms per token).
      const pacedStart = Date.now();
      await providerMock.capturedHandler!(
        makeLog({
          txHash: `0x${"b".repeat(64)}`,
          sender: SENDER,
          value: 1n,
        }),
      );
      const pacedElapsed = Date.now() - pacedStart;
      // The bucket is empty after the 10-token burst, so the 11th event must
      // wait ~1 drain interval (100ms at 10/s). Allow generous slack for timer
      // granularity — the point is it waited (vs the burst's ~0ms), not the
      // exact millisecond.
      expect(pacedElapsed).toBeGreaterThanOrEqual(50);
      expect(pacedElapsed).toBeLessThan(500);
      expect(sqs.send.mock.calls.length).toBe(11);
    });

    it("releases a jittered dispatch immediately when shutdown aborts", async () => {
      const providerMock = makeProviderManagerMock();
      const sqs = makeSqsMock();
      const controller = new AbortController();
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          sqs,
          // No pacer: this is the legacy jitter branch, which is what the
          // deployed tracker runs until this PR's pacer reaches it.
          jitterMs: 10_000,
          shutdownSignal: controller.signal,
        }),
      );
      await listener.start();

      const started = Date.now();
      const dispatch = providerMock.capturedHandler!(
        makeLog({
          txHash: `0x${"c".repeat(64)}`,
          sender: SENDER,
          value: 1n,
        }),
      );
      controller.abort();
      await dispatch;

      // Abort forwards the event now rather than cancelling it: the send
      // still happens, it just does not wait out the remaining jitter.
      expect(sqs.send).toHaveBeenCalledTimes(1);
      expect(Date.now() - started).toBeLessThan(500);
    });

    it("applies jitter up to the configured cap before forwarding", async () => {
      const randomSpy = vi.spyOn(Math, "random").mockReturnValue(1);
      vi.useFakeTimers();
      try {
        const providerMock = makeProviderManagerMock();
        const sqs = makeSqsMock();
        const listener = new EventListener(
          buildOptions({
            providerManager: providerMock.manager,
            sqs,
            jitterMs: 7_000,
          }),
        );
        await listener.start();

        const handlerPromise = providerMock.capturedHandler!(
          makeLog({
            txHash:
              "0xffff000000000000000000000000000000000000000000000000000000000000",
            sender: SENDER,
            value: 9n,
          }),
        );

        // Before advancing timers the handler has not reached SQS.
        await Promise.resolve();
        expect(sqs.send).not.toHaveBeenCalled();

        // Advance to just under the cap - still no send.
        await vi.advanceTimersByTimeAsync(6_999);
        expect(sqs.send).not.toHaveBeenCalled();

        // Advance past the cap - send happens.
        await vi.advanceTimersByTimeAsync(1);
        await handlerPromise;
        expect(sqs.send).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        randomSpy.mockRestore();
      }
    });

    it("dedup markProcessed failure -> SQS send already happened, swallowed", async () => {
      // The mark happens after the send. A mark failure must not throw out
      // of the handler (it's logged and swallowed) and must not affect the
      // SQS delivery we already made.
      const providerMock = makeProviderManagerMock();
      const dedup = makeDedupMock();
      dedup.markProcessed.mockRejectedValue(new Error("redis down"));
      const sqs = makeSqsMock();
      const listener = new EventListener(
        buildOptions({
          providerManager: providerMock.manager,
          dedup,
          sqs,
        }),
      );
      await listener.start();

      await expect(
        providerMock.capturedHandler!(
          makeLog({
            txHash:
              "0xdede000000000000000000000000000000000000000000000000000000000000",
            sender: SENDER,
            value: 1n,
          }),
        ),
      ).resolves.toBeUndefined();
      expect(sqs.send).toHaveBeenCalledTimes(1);
    });

    it("SQS message contains the correct workflowId, triggerType, and payload", async () => {
      const providerMock = makeProviderManagerMock();
      const sqs = makeSqsMock();
      const listener = new EventListener(
        buildOptions({ providerManager: providerMock.manager, sqs }),
      );
      await listener.start();

      const txHash =
        "0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
      await providerMock.capturedHandler!(
        makeLog({ txHash, sender: SENDER, value: 42n }),
      );

      expect(sqs.send).toHaveBeenCalledTimes(1);
      const command = sqs.send.mock.calls[0][0] as {
        input: {
          QueueUrl: string;
          MessageBody: string;
          MessageAttributes: Record<string, { StringValue: string }>;
        };
      };
      expect(command.input.QueueUrl).toBe(SQS_QUEUE_URL);
      expect(command.input.MessageAttributes.WorkflowId.StringValue).toBe(
        WORKFLOW_ID,
      );
      expect(command.input.MessageAttributes.TriggerType.StringValue).toBe(
        "event",
      );
      const body = JSON.parse(command.input.MessageBody) as {
        workflowId: string;
        userId: string;
        triggerType: string;
        triggerData: {
          eventName: string;
          args: { value: { value: string; type: string } };
          transactionHash: string;
        };
      };
      expect(body.workflowId).toBe(WORKFLOW_ID);
      expect(body.userId).toBe(USER_ID);
      expect(body.triggerType).toBe("event");
      expect(body.triggerData.eventName).toBe("Emitted");
      expect(body.triggerData.args.value.value).toBe("42");
      expect(body.triggerData.args.value.type).toBe("uint256");
      expect(body.triggerData.transactionHash).toBe(txHash);
    });

    it("forwards a log whose indexed field was emitted in the data, with the same arg names", async () => {
      const providerMock = makeProviderManagerMock();
      const sqs = makeSqsMock();
      const listener = new EventListener(
        buildOptions({ providerManager: providerMock.manager, sqs }),
      );
      await listener.start();

      const iface = getInterface(EVENTS_ABI_STRINGS);
      const log = {
        topics: [iface.getEvent("Emitted")?.topicHash],
        data: ethers.AbiCoder.defaultAbiCoder().encode(
          ["address", "uint256"],
          [SENDER, 5n],
        ),
        address: CONTRACT_ADDRESS,
        blockNumber: 100,
        blockHash: `0x${"3".repeat(64)}`,
        transactionHash: `0x${"f".repeat(64)}`,
        transactionIndex: 0,
        index: 0,
      } as unknown as ethers.Log;
      await providerMock.capturedHandler!(log);

      expect(sqs.send).toHaveBeenCalledTimes(1);
      const command = sqs.send.mock.calls[0][0] as {
        input: { MessageBody: string };
      };
      const body = JSON.parse(command.input.MessageBody) as {
        triggerData: {
          args: {
            sender: { value: string };
            value: { value: string };
          };
        };
      };
      expect(body.triggerData.args.sender.value.toLowerCase()).toBe(
        SENDER.toLowerCase(),
      );
      expect(body.triggerData.args.value.value).toBe("5");
    });

    it("ignores logs whose parsed name does not match eventName", async () => {
      // Build a second listener configured for a different event name; feed
      // it a log for "Emitted" and assert nothing is forwarded. Parsing the
      // log with a cache that only knows the Emitted ABI will succeed, but
      // the name filter rejects it.
      const providerMock = makeProviderManagerMock();
      const dedup = makeDedupMock();
      const sqs = makeSqsMock();
      const listener = new EventListener(
        buildOptions({
          eventName: "DifferentEvent",
          eventsAbiStrings: [
            "event Emitted(address indexed sender, uint256 value)",
            "event DifferentEvent(uint256 value)",
          ],
          rawEventsAbi: [
            ...RAW_EVENTS_ABI,
            {
              type: "event",
              name: "DifferentEvent",
              inputs: [{ name: "value", type: "uint256", indexed: false }],
            },
          ],
          providerManager: providerMock.manager,
          dedup,
          sqs,
        }),
      );
      await listener.start();
      await providerMock.capturedHandler!(
        makeLog({
          txHash:
            "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          sender: SENDER,
          value: 1n,
        }),
      );
      expect(dedup.markProcessed).not.toHaveBeenCalled();
      expect(sqs.send).not.toHaveBeenCalled();
    });
  });
});
