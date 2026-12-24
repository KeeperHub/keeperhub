import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const m = vi.hoisted(() => ({
  getSession: vi.fn(),
  deviceVerify: vi.fn(),
  deviceApprove: vi.fn(),
  authorizeAction: vi.fn(),
  defaultMembership: vi.fn(),
  getOrgRole: vi.fn(),
  cliKeyScope: vi.fn(),
  keepOrganization: vi.fn(),
}));
vi.mock("@/lib/cli-login-organization", () => ({
  keepCliLoginOrganization: m.keepOrganization,
}));
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: m.getSession,
      deviceVerify: m.deviceVerify,
      deviceApprove: m.deviceApprove,
    },
  },
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve([{ name: "Acme" }]) }),
      }),
    }),
  },
}));
vi.mock("@/lib/middleware/authorize-action", () => ({
  authorizeAction: m.authorizeAction,
}));
vi.mock("@/lib/organization/default-membership", () => ({
  defaultMembership: m.defaultMembership,
}));
vi.mock("@/lib/organization-api-key", () => ({
  CLI_KEY_DAYS: 30,
  cliKeyScope: m.cliKeyScope,
}));
vi.mock("@/lib/security/org-role", () => ({ getOrgRole: m.getOrgRole }));

import { GET, POST } from "@/app/api/user/cli-login/route";

const URL_ = "https://app.example.com/api/user/cli-login";
const APPROVAL = {
  userCode: "ABCD1234",
  organizationId: "org-1",
  code: "123456",
};
const post = (body: unknown = APPROVAL) =>
  POST(new Request(URL_, { method: "POST", body: JSON.stringify(body) }));

describe("/api/user/cli-login", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.getSession.mockResolvedValue({ user: { id: "user-1" }, session: {} });
    m.deviceVerify.mockResolvedValue({ status: "pending", client_id: "kh" });
    m.deviceApprove.mockResolvedValue({ success: true });
    m.authorizeAction.mockResolvedValue({ ok: true });
    m.defaultMembership.mockResolvedValue({ organizationId: "org-1" });
    m.getOrgRole.mockResolvedValue("member");
    m.cliKeyScope.mockResolvedValue("mcp:write");
    m.keepOrganization.mockResolvedValue(true);
  });

  it("names the organization, the access and how long it lasts", async () => {
    const res = await GET(new Request(URL_));
    expect(await res.json()).toEqual({
      organizationId: "org-1",
      organizationName: "Acme",
      access: "Read and write",
      days: 30,
    });
    m.cliKeyScope.mockResolvedValue(null);
    expect(await (await GET(new Request(URL_))).json()).toMatchObject({
      access: "Full access",
    });
  });

  it("approves once the codes pass, for a Member too", async () => {
    expect((await post()).status).toBe(200);
    expect(m.authorizeAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "cli_login",
        roleFloor: "member",
        organizationId: "org-1",
        body: expect.objectContaining({ code: "123456" }),
      })
    );
    const headers = expect.any(Headers);
    expect(m.deviceVerify).toHaveBeenCalledWith({
      query: { user_code: "ABCD1234" },
      headers,
    });
    expect(m.deviceApprove).toHaveBeenCalledExactlyOnceWith({
      body: { userCode: "ABCD1234" },
      headers,
    });
  });

  it("keeps the organization it named, before approving", async () => {
    await post();
    expect(m.keepOrganization).toHaveBeenCalledWith({
      userCode: "ABCD1234",
      userId: "user-1",
      organizationId: "org-1",
    });
    expect(m.keepOrganization.mock.invocationCallOrder[0]).toBeLessThan(
      m.deviceApprove.mock.invocationCallOrder[0]
    );
    m.deviceApprove.mockClear();
    m.keepOrganization.mockResolvedValue(false);
    expect((await post()).status).toBe(409);
    expect(m.deviceApprove).not.toHaveBeenCalled();
  });

  it("does not approve another organization than the page showed", async () => {
    const res = await post({ ...APPROVAL, organizationId: "org-2" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "organization_changed" });
    expect(m.deviceApprove).not.toHaveBeenCalled();
  });

  it("says so when the approval itself fails", async () => {
    m.deviceApprove.mockRejectedValueOnce(new Error("expired"));
    expect((await post()).status).toBe(409);
    m.deviceApprove.mockResolvedValueOnce({ success: false });
    expect((await post()).status).toBe(409);
  });

  it("does not approve when the codes are refused", async () => {
    m.authorizeAction.mockResolvedValue({
      ok: false,
      response: Response.json({ code: "factors_required" }, { status: 401 }),
    });
    const res = await post();
    expect(res.status).toBe(401);
    expect(m.deviceApprove).not.toHaveBeenCalled();
  });

  it("refuses a viewer, someone with no organization and someone signed out", async () => {
    m.getOrgRole.mockResolvedValue("viewer");
    expect((await post()).status).toBe(403);
    expect((await GET(new Request(URL_))).status).toBe(403);
    m.defaultMembership.mockResolvedValue(undefined);
    expect((await post()).status).toBe(403);
    m.getSession.mockResolvedValue(null);
    expect((await post()).status).toBe(401);
    expect(m.deviceApprove).not.toHaveBeenCalled();
  });

  it("refuses a used, expired or someone else's code before asking for codes", async () => {
    m.deviceVerify.mockResolvedValueOnce({ status: "approved", client_id: "" });
    expect((await post()).status).toBe(409);
    m.deviceVerify.mockRejectedValueOnce(new Error("expired"));
    expect((await post()).status).toBe(409);
    m.deviceVerify.mockResolvedValueOnce({ status: "pending" });
    expect((await post()).status).toBe(409);
    expect((await post({})).status).toBe(409);
    expect(m.authorizeAction).not.toHaveBeenCalled();
    expect(m.deviceApprove).not.toHaveBeenCalled();
  });
});
