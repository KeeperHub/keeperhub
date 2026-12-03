// Contract test for GET /api/cron/builder-coverage: the scheduler only, each chain's status
// (502 when a chain's run failed, so the CronJob retries), 500 when the run itself throws.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InternalServiceAuthResult } from "@/lib/internal-service-auth";

vi.mock("server-only", () => ({}));

let mockAuthResult: InternalServiceAuthResult = {
  authenticated: true,
  caller: "scheduler",
  scheme: "hmac",
};
vi.mock("@/lib/internal-service-auth", () => ({
  authenticateInternalService: vi.fn(() => Promise.resolve(mockAuthResult)),
}));

const { mockRun, mockLogSystemError } = vi.hoisted(() => ({
  mockRun: vi.fn(),
  mockLogSystemError: vi.fn(),
}));

vi.mock("@/lib/web3/bundles/builder-coverage-job", () => ({
  runBuilderCoverage: mockRun,
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "database" },
  logSystemError: mockLogSystemError,
}));

import { GET } from "@/app/api/cron/builder-coverage/route";
import { authenticateInternalService } from "@/lib/internal-service-auth";

const URL = "http://localhost:3000/api/cron/builder-coverage";

describe("/api/cron/builder-coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthResult = {
      authenticated: true,
      caller: "scheduler",
      scheme: "hmac",
    };
    mockRun.mockResolvedValue([
      { chainId: 1, status: "failed" },
      { chainId: 11_155_111, status: "skipped" },
    ]);
  });

  it("passes the request to authenticateInternalService", async () => {
    const request = new Request(URL);
    await GET(request);
    expect(authenticateInternalService).toHaveBeenCalledWith(request);
  });

  it("answers 502 with each chain's status when a chain's run failed, so the job retries", async () => {
    const response = await GET(new Request(URL));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      chains: [
        { chainId: 1, status: "failed" },
        { chainId: 11_155_111, status: "skipped" },
      ],
    });
  });

  it("answers 200 when every chain ran ok or was skipped", async () => {
    mockRun.mockResolvedValue([
      { chainId: 1, status: "ok" },
      { chainId: 11_155_111, status: "skipped" },
    ]);
    const response = await GET(new Request(URL));
    expect(response.status).toBe(200);
  });

  it.each(["executor", "events", "mcp", "hub"] as const)(
    "refuses the %s caller",
    async (caller) => {
      mockAuthResult = { authenticated: true, caller, scheme: "hmac" };
      const response = await GET(new Request(URL));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: "This endpoint is only callable by the scheduler.",
      });
      expect(mockRun).not.toHaveBeenCalled();
    }
  );

  it("refuses a request that does not authenticate", async () => {
    mockAuthResult = {
      authenticated: false,
      error: "Invalid signature",
      status: 401,
    };
    const response = await GET(new Request(URL));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Invalid signature" });
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("answers 500 and pages when the run throws", async () => {
    const error = new Error("connection refused");
    mockRun.mockRejectedValue(error);
    const response = await GET(new Request(URL));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "builder coverage failed" });
    expect(mockLogSystemError).toHaveBeenCalledWith(
      "database",
      "[BuilderCoverage] Run failed",
      error,
      { endpoint: "/api/cron/builder-coverage" }
    );
  });
});
