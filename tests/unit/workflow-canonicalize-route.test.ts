import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  creator: vi.fn(),
  dryRun: vi.fn(),
  logSystemError: vi.fn(),
}));

vi.mock("@/lib/middleware/auth-helpers", async () => {
  const { apiError } = await import("@/lib/errors/api-envelope");
  return {
    getDualCreatorContext: mocks.creator,
    authFailureResponse: (
      failure: { status: number; code: string; error: string },
      headers: Headers
    ) =>
      apiError({
        status: failure.status,
        code: failure.code,
        detail: failure.error,
        requestHeaders: headers,
      }),
  };
});
vi.mock("@/lib/workflow/apply-definition", () => ({
  dryRunWorkflowDefinition: mocks.dryRun,
}));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemError: mocks.logSystemError,
}));

import { POST } from "@/app/api/workflows/canonicalize/route";

const NODES = [
  {
    id: "t1",
    type: "trigger",
    position: { x: 0, y: 0 },
    data: { type: "trigger", label: "", config: { triggerType: "Manual" } },
  },
];

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/workflows/canonicalize", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.creator.mockResolvedValue({
    organizationId: "org-1",
    userId: "user-1",
    authMethod: "api-key",
    apiKeyId: null,
    scope: "mcp:write",
  });
  mocks.dryRun.mockResolvedValue([]);
});

describe("POST /api/workflows/canonicalize errors", () => {
  it("renders an auth failure as the standard envelope", async () => {
    mocks.creator.mockResolvedValue({
      error: "No active organization",
      code: "invalid_input",
      status: 400,
    });
    const response = await POST(request({ nodes: NODES, edges: [] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "invalid_input",
      detail: "No active organization",
    });
  });

  it("answers an unexpected failure with a fixed message and logs the cause", async () => {
    mocks.dryRun.mockRejectedValue(new Error("connection to 10.0.0.5 refused"));
    const response = await POST(request({ nodes: NODES, edges: [] }));
    expect(response.status).toBe(500);
    const body = (await response.json()) as Record<string, string>;
    expect(body.error).toBe("internal_error");
    expect(body.detail).toBe("Failed to canonicalize workflow");
    expect(JSON.stringify(body)).not.toContain("10.0.0.5");
    expect(typeof body.request_id).toBe("string");
    expect(mocks.logSystemError).toHaveBeenCalledTimes(1);
  });

  it("refuses a read-scope API key with a 403 before reading the body", async () => {
    mocks.creator.mockResolvedValue({
      organizationId: "org-1",
      userId: "user-1",
      authMethod: "api-key",
      apiKeyId: "key-1",
      scope: "mcp:read",
    });
    const response = await POST(request({ nodes: NODES, edges: [] }));
    expect(response.status).toBe(403);
    expect(mocks.dryRun).not.toHaveBeenCalled();
  });

  it("answers an oversized body with 413 in the envelope", async () => {
    const response = await POST(
      request({ nodes: NODES, edges: [] }, { "content-length": "2000000" })
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: "payload_too_large",
    });
  });
});
