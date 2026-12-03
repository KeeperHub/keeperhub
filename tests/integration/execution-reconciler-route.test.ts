/**
 * Contract test for GET /api/cron/execution-reconciler. The route is the only
 * thing that settles `unconfirmed` executions, and it is reached by the
 * `execution-reconciler` CronJob through deploy/scripts/reaper.sh, which signs
 * with the internal-service HMAC scheme. This file asserts the route's handling
 * of the auth verdict and of the reconciler's result, not the verdict logic
 * itself (covered by tests/unit/internal-service-auth.test.ts), so
 * authenticateInternalService is mocked the same way the reaper route test
 * mocks it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InternalServiceAuthResult } from "@/lib/internal-service-auth";

let mockAuthResult: InternalServiceAuthResult = {
  authenticated: true,
  caller: "scheduler",
  scheme: "hmac",
};
vi.mock("@/lib/internal-service-auth", () => ({
  authenticateInternalService: vi.fn(() => Promise.resolve(mockAuthResult)),
}));

const {
  mockReconcile,
  mockLogSystemError,
  mockLogSystemWarn,
  mockSweep,
  mockStranded,
} = vi.hoisted(() => ({
  mockReconcile: vi.fn(),
  mockLogSystemError: vi.fn(),
  mockLogSystemWarn: vi.fn(),
  mockSweep: vi.fn(),
  mockStranded: vi.fn(),
}));

vi.mock("@/lib/billing/payg/refund", () => ({
  sweepOwedChargesOfFreeRuns: mockSweep,
  alertStrandedCredits: mockStranded,
  JOB_STATEMENT_TIMEOUT_MS: 5000,
}));

vi.mock("@/lib/execute/reconcile-executions", () => ({
  reconcileUnconfirmedExecutions: mockReconcile,
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "database", BILLING: "billing" },
  logSystemError: mockLogSystemError,
  logSystemWarn: mockLogSystemWarn,
}));

import { GET } from "@/app/api/cron/execution-reconciler/route";
import { authenticateInternalService } from "@/lib/internal-service-auth";

const DIGITS = /^\d+$/;

const EMPTY_SUMMARY = {
  examined: 0,
  completed: 0,
  failed: 0,
  stillUnconfirmed: 0,
  deferred: 0,
};

function createRequest(headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/cron/execution-reconciler", {
    headers: { "X-KH-Caller": "scheduler", ...headers },
  });
}

describe("/api/cron/execution-reconciler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReconcile.mockResolvedValue({
      direct: EMPTY_SUMMARY,
      workflows: EMPTY_SUMMARY,
      lateBundles: { examined: 0, landed: 0, replaced: 0, runsChecked: 0 },
    });
    mockAuthResult = {
      authenticated: true,
      caller: "scheduler",
      scheme: "hmac",
    };
    delete process.env.CRON_SECRET;
    mockSweep.mockResolvedValue(0);
    mockStranded.mockResolvedValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A job that moves the clock on by ms before it resolves. */
  const takes = (ms: number) => () => {
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve(0);
  };

  it("passes both credit jobs the pass's start time, not the time after the reconcile", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T10:01:50Z"));
    mockReconcile.mockImplementation(() => {
      vi.setSystemTime(new Date("2026-11-29T10:02:20Z"));
      return Promise.resolve({
        direct: EMPTY_SUMMARY,
        workflows: EMPTY_SUMMARY,
        lateBundles: { examined: 0, landed: 0, replaced: 0, runsChecked: 0 },
      });
    });

    const response = await GET(createRequest());

    expect(response.status).toBe(200);
    const [startedAt] = mockStranded.mock.calls[0] as [Date];
    expect(startedAt.toISOString()).toBe("2026-11-29T10:01:50.000Z");
    expect(mockSweep.mock.calls[0]?.[0]).toBe(startedAt);
  });

  it("warns when a credit job takes over 2 s, with its duration, and not at 2 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mockSweep.mockImplementation(takes(2001));
    mockStranded.mockImplementation(takes(2000));

    const response = await GET(createRequest());

    expect(response.status).toBe(200);
    expect(mockLogSystemWarn).toHaveBeenCalledTimes(1);
    expect(mockLogSystemWarn).toHaveBeenCalledWith(
      "billing",
      "[PAYG] The credit repair sweep took over 2 s; each statement is cut off at 5 s",
      expect.any(Error),
      { endpoint: "/api/cron/execution-reconciler", duration_ms: "2001" }
    );
  });

  it("warns for a slow stranded credit report too, and stays quiet for fast jobs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mockStranded.mockImplementation(takes(4500));

    await GET(createRequest());

    expect(mockLogSystemWarn).toHaveBeenCalledTimes(1);
    expect(mockLogSystemWarn).toHaveBeenCalledWith(
      "billing",
      "[PAYG] The stranded credit report took over 2 s; each statement is cut off at 5 s",
      expect.any(Error),
      { endpoint: "/api/cron/execution-reconciler", duration_ms: "4500" }
    );
  });

  it("runs the PAYG credit sweep and the stranded credit report once each pass, with the pass's start time", async () => {
    const before = Date.now();
    const response = await GET(createRequest());

    expect(response.status).toBe(200);
    expect(mockSweep).toHaveBeenCalledTimes(1);
    expect(mockStranded).toHaveBeenCalledTimes(1);
    const [startedAt] = mockStranded.mock.calls[0] as [Date];
    expect(startedAt).toBeInstanceOf(Date);
    expect(startedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(mockSweep.mock.calls[0]?.[0]).toBe(startedAt);
  });

  it("a failed credit sweep is logged and skips neither the report nor the reconcile", async () => {
    mockSweep.mockRejectedValue(new Error("db down"));

    const response = await GET(createRequest());

    expect(response.status).toBe(200);
    expect(mockStranded).toHaveBeenCalledTimes(1);
    expect(mockLogSystemError).toHaveBeenCalledWith(
      "billing",
      "[PAYG] The credit repair sweep failed; the next pass retries it",
      expect.any(Error),
      {
        endpoint: "/api/cron/execution-reconciler",
        duration_ms: expect.stringMatching(DIGITS),
      }
    );
  });

  it("a failed stranded credit report is logged on its own", async () => {
    mockStranded.mockRejectedValue(new Error("timeout"));

    const response = await GET(createRequest());

    expect(response.status).toBe(200);
    expect(mockSweep).toHaveBeenCalledTimes(1);
    expect(mockLogSystemError).toHaveBeenCalledWith(
      "billing",
      "[PAYG] The stranded credit report failed; the next report pass retries it",
      expect.any(Error),
      {
        endpoint: "/api/cron/execution-reconciler",
        duration_ms: expect.stringMatching(DIGITS),
      }
    );
  });

  it("logs how long a failed credit job ran, so a timeout shows apart from other failures", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mockSweep.mockImplementation(() => {
      vi.setSystemTime(Date.now() + 5001);
      return Promise.reject(new Error("canceling statement due to timeout"));
    });

    await GET(createRequest());

    expect(mockLogSystemWarn).not.toHaveBeenCalled();
    expect(mockLogSystemError).toHaveBeenCalledWith(
      "billing",
      "[PAYG] The credit repair sweep failed; the next pass retries it",
      expect.any(Error),
      { endpoint: "/api/cron/execution-reconciler", duration_ms: "5001" }
    );
  });

  it("a failed reconcile still runs the credit sweep and the report, and answers 500", async () => {
    mockReconcile.mockRejectedValue(new Error("rpc down"));

    const response = await GET(createRequest());

    expect(response.status).toBe(500);
    expect(mockSweep).toHaveBeenCalledTimes(1);
    expect(mockStranded).toHaveBeenCalledTimes(1);
  });

  it("the sweep does not run when the request is not authenticated", async () => {
    mockAuthResult = { authenticated: false, error: "no", status: 401 };

    await GET(createRequest());

    expect(mockSweep).not.toHaveBeenCalled();
  });

  it("passes the request to authenticateInternalService", async () => {
    const request = createRequest();
    await GET(request);

    expect(authenticateInternalService).toHaveBeenCalledWith(request);
  });

  it("returns the auth verdict's status and error when rejected", async () => {
    mockAuthResult = {
      authenticated: false,
      error: "Timestamp outside replay window",
      status: 401,
    };

    const response = await GET(createRequest());

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: "Timestamp outside replay window",
    });
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it("no longer accepts a CRON_SECRET bearer token", async () => {
    process.env.CRON_SECRET = "legacy-cron-secret";
    mockAuthResult = {
      authenticated: false,
      error: "Missing auth headers",
      status: 401,
    };

    const response = await GET(
      new Request("http://localhost:3000/api/cron/execution-reconciler", {
        headers: { authorization: "Bearer legacy-cron-secret" },
      })
    );

    expect(response.status).toBe(401);
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it("returns the reconcile report on success", async () => {
    const report = {
      direct: { ...EMPTY_SUMMARY, examined: 2, completed: 1, failed: 1 },
      workflows: { ...EMPTY_SUMMARY, examined: 1, stillUnconfirmed: 1 },
    };
    mockReconcile.mockResolvedValue(report);

    const response = await GET(createRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(report);
    expect(mockReconcile).toHaveBeenCalledTimes(1);
  });

  it("returns 500 and logs when reconciliation throws", async () => {
    mockReconcile.mockRejectedValue(new Error("connection refused"));

    const response = await GET(createRequest());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "reconcile failed" });
    expect(mockLogSystemError).toHaveBeenCalledWith(
      "database",
      "Failed to reconcile unconfirmed executions",
      expect.any(Error),
      { endpoint: "/api/cron/execution-reconciler" }
    );
  });
});
