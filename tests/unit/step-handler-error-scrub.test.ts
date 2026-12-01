import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { WORKFLOW_ENGINE: "workflow_engine" },
  logSystemError: vi.fn(),
}));
vi.mock("@/lib/metrics/instrumentation/workflow", () => ({
  recordStepMetrics: vi.fn(),
}));
// The claim guard is covered in step-claim.test.ts; stub it so this file
// stays about error scrubbing and does not reach Redis or the database.
vi.mock("@/lib/workflow/executor/step-claim", () => ({
  acquireStepClaim: vi.fn(() => Promise.resolve({ outcome: "run" })),
  releaseStepClaim: vi.fn(() => Promise.resolve()),
  stepClaimScope: vi.fn((scope: unknown) => scope),
}));
// The plan gate is covered in step-handler-plan-gate.test.ts.
vi.mock("@/lib/features/plan-gate", () => ({
  checkActionPlanGate: vi.fn(() => Promise.resolve(null)),
}));
vi.mock("@/lib/workflow/executor/logging", () => ({
  incrementCompletedSteps: vi.fn(),
  logStepCompleteDb: vi.fn(),
  logStepStartDb: vi.fn(),
  logWorkflowCompleteDb: vi.fn(),
  updateCurrentStep: vi.fn(),
}));

import { recordStepMetrics } from "@/lib/metrics/instrumentation/workflow";
import {
  logStepCompleteDb,
  logStepStartDb,
} from "@/lib/workflow/executor/logging";
import {
  type StepContext,
  withStepLogging,
} from "@/lib/workflow/executor/step-handler";

const FAKE_DRPC_KEY = "FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAAAAAAAAAAAAAA";
const KEYED_URL = `https://lb.drpc.live/ethereum/${FAKE_DRPC_KEY}`;
// A legacy signed transfer (RLP list of 95 bytes), as ethers prints it.
const SIGNED_TX_BODY = `f85f800182520894${"11".repeat(20)}8080${"1b"}a0${"22".repeat(32)}a0${"33".repeat(32)}`;
const SIGNED_TX = `0x${SIGNED_TX_BODY}`;

const web3Context: StepContext = {
  executionId: "exec-1",
  nodeId: "node-1",
  nodeName: "Query Poke Events",
  nodeType: "web3/query-events",
};

const webhookContext: StepContext = {
  executionId: "exec-1",
  nodeId: "node-2",
  nodeName: "Notify",
  nodeType: "webhook/send-webhook",
};

describe("withStepLogging error redaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(logStepStartDb).mockResolvedValue({
      logId: "log-1",
      startTime: Date.now(),
    });
  });

  it("drops entire provider URLs (host included) from web3 step error results", async () => {
    const rawError = `Event query failed: RPC failed on both endpoints. Fallback: server response 400 Bad Request (info={ "requestUrl": "${KEYED_URL}" })`;

    const result = await withStepLogging({ _context: web3Context }, () =>
      Promise.resolve({ success: false, error: rawError })
    );

    expect(result.error).not.toContain(FAKE_DRPC_KEY);
    expect(result.error).not.toContain("lb.drpc.live");
    expect(result.error).toContain("[REDACTED-URL]");
    expect(result.error).toContain("RPC failed on both endpoints");

    expect(logStepCompleteDb).toHaveBeenCalledTimes(1);
    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(persisted.error).not.toContain("lb.drpc.live");
    // The result object is persisted whole as output/outputRaw; its error
    // field must carry the redacted string too.
    expect((persisted.outputRaw as { error: string }).error).not.toContain(
      "lb.drpc.live"
    );
    expect((persisted.output as { error: string }).error).not.toContain(
      "lb.drpc.live"
    );

    const metrics = vi.mocked(recordStepMetrics).mock.calls[0][0];
    expect(metrics.error).not.toContain("lb.drpc.live");
  });

  it("keeps user-owned URLs in non-web3 step errors while dropping keyed ones", async () => {
    const rawError = `Failed to send webhook: https://users-own-site.com/hook returned 502 (upstream ${KEYED_URL})`;

    const result = await withStepLogging({ _context: webhookContext }, () =>
      Promise.resolve({ success: false, error: rawError })
    );

    expect(result.error).toContain("https://users-own-site.com/hook");
    expect(result.error).not.toContain(FAKE_DRPC_KEY);
    expect(result.error).not.toContain("lb.drpc.live");
    expect(result.error).toContain("[REDACTED-URL]");
  });

  it("redacts thrown web3 step errors and rethrows with the clean message", async () => {
    const thrown = new Error(
      `could not coalesce error (info={ "requestUrl": "${KEYED_URL}" }, code=UNKNOWN_ERROR, version=6.16.0)`
    );

    await expect(
      withStepLogging({ _context: web3Context }, () => Promise.reject(thrown))
    ).rejects.toSatisfy((error: unknown) => {
      const message = (error as Error).message;
      expect(message).not.toContain(FAKE_DRPC_KEY);
      expect(message).not.toContain("lb.drpc.live");
      expect(message).toContain("[REDACTED-URL]");
      return true;
    });

    expect(logStepCompleteDb).toHaveBeenCalledTimes(1);
    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(persisted.error).not.toContain("lb.drpc.live");
  });

  it("does not redact a success-carrying error (softened failOnError result)", async () => {
    const rawError = `Contract call failed: could not coalesce error (info={ "requestUrl": "${KEYED_URL}" }, code=UNKNOWN_ERROR)`;

    const result = await withStepLogging({ _context: web3Context }, () =>
      Promise.resolve({ success: true, error: rawError })
    );

    // withStepLogging only redacts the success: false branch. A softened
    // write-contract result (failOnError=false) is success: true, so it
    // gets no redaction here; applyFailOnError in write-contract-core.ts
    // must redact it before it ever reaches this point.
    expect(result.error).toBe(rawError);
  });

  it("removes a signed tx from the thrown error's message, stack and fields", async () => {
    const thrown = Object.assign(
      new Error(
        `insufficient funds for intrinsic transaction cost (transaction="${SIGNED_TX}", code=INSUFFICIENT_FUNDS)`
      ),
      {
        code: "INSUFFICIENT_FUNDS",
        transaction: SIGNED_TX,
        info: { payload: { params: [SIGNED_TX] } },
      }
    );

    await expect(
      withStepLogging({ _context: webhookContext }, () =>
        Promise.reject(thrown)
      )
    ).rejects.toSatisfy((error: unknown) => {
      expect((error as Error).message).toContain("insufficient funds");
      expect((error as Error).message).not.toContain(SIGNED_TX_BODY);
      expect(String((error as Error).stack)).not.toContain(SIGNED_TX_BODY);
      expect(JSON.stringify(error)).not.toContain(SIGNED_TX_BODY);
      return true;
    });

    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(persisted.error).not.toContain(SIGNED_TX_BODY);
  });

  it("redacts provider URLs in the thrown error's stack too", async () => {
    const thrown = new Error(`fetch ${KEYED_URL} failed with 401`);
    // Read the stack first, as a logger would: V8 then keeps the old text.
    expect(thrown.stack).toContain(FAKE_DRPC_KEY);

    await expect(
      withStepLogging({ _context: web3Context }, () => Promise.reject(thrown))
    ).rejects.toSatisfy((error: unknown) => {
      expect(String((error as Error).stack)).not.toContain(FAKE_DRPC_KEY);
      expect(String((error as Error).stack)).not.toContain("lb.drpc.live");
      return true;
    });
  });

  it("removes a signed tx from every field of an error result", async () => {
    const result = await withStepLogging({ _context: web3Context }, () =>
      Promise.resolve({
        success: false,
        error: `Transaction send outcome could not be determined (${SIGNED_TX})`,
        details: { transaction: SIGNED_TX },
      })
    );

    expect(JSON.stringify(result)).not.toContain(SIGNED_TX_BODY);
    expect(result.error).toContain("could not be determined");
    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(JSON.stringify(persisted.output)).not.toContain(SIGNED_TX_BODY);
    expect(persisted.error).not.toContain(SIGNED_TX_BODY);
  });

  it("replaces a frozen thrown error with a new Error carrying the redacted text", async () => {
    const frozen = Object.freeze(
      new Error(`fetch ${KEYED_URL} failed with 401: ${SIGNED_TX}`)
    );

    const rejected = await withStepLogging({ _context: web3Context }, () =>
      Promise.reject(frozen)
    ).catch((error: unknown) => error);
    expect(rejected).not.toBe(frozen);
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toContain("failed with 401");
    expect((rejected as Error).message).not.toContain(SIGNED_TX_BODY);
    expect((rejected as Error).stack ?? "").not.toContain(SIGNED_TX_BODY);
  });

  it("replaces a thrown error whose writes are ignored without throwing (sloppy mode, as the executor runs)", async () => {
    // A set trap that reports success but stores nothing: what a frozen error does under tsx's CommonJS.
    const original = new Error(`insufficient funds: ${SIGNED_TX}`);
    const silent = new Proxy(original, { set: () => true });

    const rejected = await withStepLogging({ _context: web3Context }, () =>
      Promise.reject(silent)
    ).catch((error: unknown) => error);
    expect(rejected).not.toBe(silent);
    expect((rejected as Error).message).not.toContain(SIGNED_TX_BODY);
    expect((rejected as Error).stack ?? "").not.toContain(SIGNED_TX_BODY);
    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(String(persisted.error)).not.toContain(SIGNED_TX_BODY);
  });

  it("still scrubs the fields of a frozen error", async () => {
    const info = { payload: { params: [SIGNED_TX] } };
    const frozen = Object.freeze(
      Object.assign(new Error("insufficient funds"), { info })
    );

    await withStepLogging({ _context: web3Context }, () =>
      Promise.reject(frozen)
    ).catch(() => undefined);
    expect(info.payload.params[0]).toBe("[REDACTED-SIGNED-TX]");
  });

  it("replaces a thrown error whose nested field cannot be scrubbed", async () => {
    const error = Object.assign(new Error("insufficient funds"), {
      transaction: Object.freeze({ raw: SIGNED_TX }),
    });

    const rejected = await withStepLogging({ _context: web3Context }, () =>
      Promise.reject(error)
    ).catch((thrown: unknown) => thrown);
    expect(rejected).not.toBe(error);
    expect((rejected as Error).message).toBe("insufficient funds");
    expect(JSON.stringify(rejected)).not.toContain(SIGNED_TX_BODY);
  });

  it("replaces a thrown plain object with a frozen field by a scrubbed Error", async () => {
    const thrown = { code: "X", details: Object.freeze({ raw: SIGNED_TX }) };

    const rejected = await withStepLogging({ _context: web3Context }, () =>
      Promise.reject(thrown)
    ).catch((value: unknown) => value);
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).not.toContain(SIGNED_TX_BODY);
  });

  it("stores the redacted text for an error result whose error field is not writable", async () => {
    const result = { success: false as const, details: {} } as {
      success: false;
      error?: string;
      details: object;
    };
    Object.defineProperty(result, "error", {
      value: `refused: ${SIGNED_TX}`,
      writable: false,
      enumerable: true,
    });

    await withStepLogging({ _context: web3Context }, () =>
      Promise.resolve(result)
    );

    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(JSON.stringify(persisted.output)).not.toContain(SIGNED_TX_BODY);
    expect(String(persisted.error)).not.toContain(SIGNED_TX_BODY);
  });

  it("stores a frozen error result as a scrubbed copy", async () => {
    const result = Object.freeze({
      success: false as const,
      error: `refused: ${SIGNED_TX}`,
      details: { raw: SIGNED_TX },
    });

    await withStepLogging({ _context: web3Context }, () =>
      Promise.resolve(result)
    );

    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(JSON.stringify(persisted.output)).not.toContain(SIGNED_TX_BODY);
    expect(String(persisted.error)).not.toContain(SIGNED_TX_BODY);
  });

  it("scrubs a signed tx past the in-place walk budget from the stored result", async () => {
    const result = {
      success: false as const,
      error: "refused",
      details: new Array<number>(60_000).fill(1),
      transaction: SIGNED_TX,
    };

    await withStepLogging({ _context: web3Context }, () =>
      Promise.resolve(result)
    );

    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(JSON.stringify(persisted.output)).not.toContain(SIGNED_TX_BODY);
    expect(result.transaction).toBe("[REDACTED-SIGNED-TX]");
    expect(result.details).toHaveLength(60_000);
  });

  it("falls back to the text scrub when a field cannot be written", async () => {
    const result = {
      success: false as const,
      error: "x",
      details: Object.freeze({ raw: SIGNED_TX }),
    };

    await withStepLogging({ _context: web3Context }, () =>
      Promise.resolve(result)
    );

    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(JSON.stringify(persisted.output)).not.toContain(SIGNED_TX_BODY);
    expect(JSON.stringify(result)).not.toContain(SIGNED_TX_BODY);
  });

  it("keeps BigInt fields when the stored-result fallback runs", async () => {
    const result = {
      success: false as const,
      error: "refused",
      gas: BigInt(21_000),
      details: new Array<number>(60_000).fill(1),
      transaction: SIGNED_TX,
    };

    await withStepLogging({ _context: web3Context }, () =>
      Promise.resolve(result)
    );

    const persisted = vi.mocked(logStepCompleteDb).mock.calls[0][0];
    expect(JSON.stringify(persisted.output)).not.toContain(SIGNED_TX_BODY);
    // Not dropped: the fallback serializes BigInt the way storage does.
    expect((result as Record<string, unknown>).gas).toBe("21000");
    expect(result.details).toHaveLength(60_000);
  });

  it("scrubs thrown strings and thrown plain objects", async () => {
    await expect(
      withStepLogging({ _context: web3Context }, () =>
        Promise.reject(`refused ${SIGNED_TX} at ${KEYED_URL}`)
      )
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBe("refused [REDACTED-SIGNED-TX] at [REDACTED-URL]");
      return true;
    });

    const plain = { message: "refused", transaction: SIGNED_TX };
    await expect(
      withStepLogging({ _context: web3Context }, () => Promise.reject(plain))
    ).rejects.toBe(plain);
    expect(plain.transaction).toBe("[REDACTED-SIGNED-TX]");
  });
});
