import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  audit: vi.fn(),
  setPolicy: vi.fn(),
}));
vi.mock("@/lib/rpc/engine/org/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/engine/org/http")>()),
  authorizeRpcRequest: mocks.authorize,
  auditRpcChange: mocks.audit,
}));
vi.mock("@/lib/rpc/engine/org/service", () => ({
  getOrgRpcPolicyView: vi.fn(),
  setOrgRpcPolicy: mocks.setPolicy,
}));

import { PUT } from "@/app/api/organizations/[organizationId]/rpc-policy/route";

const POLICY = {
  chainId: 1,
  ownRpcOnly: false,
  broadcastViaKeeperhub: true,
  buildersUnderOwnRpcOnly: false,
};

function put(body: unknown): Promise<Response> {
  return PUT(
    new Request("http://localhost/api/organizations/org_1/rpc-policy", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ organizationId: "org_1" }) }
  );
}

describe("PUT /api/organizations/[organizationId]/rpc-policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authorize.mockResolvedValue({ ok: true, userId: "user_1" });
    mocks.setPolicy.mockResolvedValue({ ok: true, policy: POLICY });
  });

  it("changes only the settings in the body", async () => {
    const response = await put({ chainId: 1, broadcastViaKeeperhub: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(POLICY);
    expect(mocks.setPolicy).toHaveBeenCalledWith({
      organizationId: "org_1",
      userId: "user_1",
      chainId: 1,
      broadcastViaKeeperhub: true,
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ after: POLICY })
    );
  });

  it("still takes the own-RPC-only body older callers send", async () => {
    const response = await put({ chainId: 1, ownRpcOnly: true });
    expect(response.status).toBe(200);
    expect(mocks.setPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 1, ownRpcOnly: true })
    );
  });

  it("refuses a body that changes nothing", async () => {
    const response = await put({ chainId: 1 });
    expect(response.status).toBe(400);
    expect(mocks.setPolicy).not.toHaveBeenCalled();
  });

  it("leaves members who cannot manage endpoints out", async () => {
    mocks.authorize.mockResolvedValue(
      NextResponse.json({ error: "Forbidden" }, { status: 403 })
    );
    const response = await put({ chainId: 1, buildersUnderOwnRpcOnly: true });
    expect(response.status).toBe(403);
    expect(mocks.setPolicy).not.toHaveBeenCalled();
  });
});
