import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  check: vi.fn(),
}));
vi.mock("@/lib/rpc/engine/org/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/engine/org/http")>()),
  authorizeRpcRequest: mocks.authorize,
}));
vi.mock("@/lib/rpc/engine/org/service", () => ({
  checkUnsavedRpcUrls: mocks.check,
}));

import { POST } from "@/app/api/organizations/[organizationId]/rpc-configs/verify/route";

const SECRET_URL = "https://rpc.example.com/v2/secretkey0123456789";

function post(organizationId: string, body: unknown): Promise<Response> {
  return POST(
    new Request(
      `http://localhost/api/organizations/${organizationId}/rpc-configs/verify`,
      { method: "POST", body: JSON.stringify(body) }
    ),
    { params: Promise.resolve({ organizationId }) }
  );
}

describe("POST /api/organizations/[organizationId]/rpc-configs/verify", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authorize.mockResolvedValue({ ok: true, userId: "user_1" });
    mocks.check.mockResolvedValue({
      ok: true,
      allOk: true,
      verification: {
        httpPrimary: { ok: true, checkedAt: "2026-01-01T00:00:00.000Z" },
      },
    });
  });

  it("answers with each URL's check and never the URL", async () => {
    const response = await post("org_ok", {
      chainId: 1,
      urls: { httpPrimary: SECRET_URL },
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ allOk: true });
    expect(text).not.toContain("secretkey");
    expect(mocks.check).toHaveBeenCalledWith({
      chainId: 1,
      urls: { httpPrimary: SECRET_URL },
    });
  });

  it("refuses a body with no URL to test", async () => {
    const response = await post("org_empty", { chainId: 1, urls: {} });
    expect(response.status).toBe(400);
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it("leaves members who cannot manage endpoints out", async () => {
    mocks.authorize.mockResolvedValue(
      NextResponse.json({ error: "Forbidden" }, { status: 403 })
    );
    const response = await post("org_member", {
      chainId: 1,
      urls: { httpPrimary: SECRET_URL },
    });
    expect(response.status).toBe(403);
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it("limits how many URLs one member can test a minute", async () => {
    const body = {
      chainId: 1,
      urls: {
        httpPrimary: SECRET_URL,
        httpFallback: SECRET_URL,
        wssPrimary: "wss://rpc.example.com/ws",
      },
    };
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt++) {
      statuses.push((await post("org_busy", body)).status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});
