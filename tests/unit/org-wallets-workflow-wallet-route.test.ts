import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const m = vi.hoisted(() => ({
  getSession: vi.fn(),
  getOrgRole: vi.fn(async (): Promise<string | null> => "owner"),
  twoFactor: true,
  authorizeAction: vi.fn(),
  getDualAuthContext: vi.fn(),
  loadWalletWorkflow: vi.fn(),
  checkWorkflowWalletChange: vi.fn(),
  workflowWalletView: vi.fn(),
  workflowWalletDetails: vi.fn((..._args: unknown[]) => ["details"]),
  saveWorkflowWalletSetting: vi.fn(),
  recordAuditEvent: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: m.getSession } } }));
vi.mock("@/lib/security/org-role", () => ({ getOrgRole: m.getOrgRole }));
vi.mock("@/lib/middleware/authorize-action", () => ({
  authorizeAction: m.authorizeAction,
  hasTwoFactor: async () => m.twoFactor,
  secondFactorPending: (session: { session: { requiresMfa?: boolean } }) =>
    session.session.requiresMfa
      ? NextResponse.json({ code: "mfa_pending" }, { status: 403 })
      : null,
}));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: m.getDualAuthContext,
}));
vi.mock("@/lib/org-wallets/workflow-wallet", () => ({
  checkWorkflowWalletChange: m.checkWorkflowWalletChange,
  loadOrganizationName: async () => "Acme",
  loadWalletWorkflow: m.loadWalletWorkflow,
  workflowWalletDetails: m.workflowWalletDetails,
  workflowWalletView: m.workflowWalletView,
}));
vi.mock("@/lib/org-wallets/repository", () => ({
  listOrgWallets: async () => [],
  saveWorkflowWalletSetting: m.saveWorkflowWalletSetting,
}));
vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: m.recordAuditEvent,
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "db" },
  logSystemError: vi.fn(),
}));

import { GET, PUT } from "@/app/api/workflows/[workflowId]/wallet/route";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { WALLET_AUDIT_ACTION, WALLET_ERROR } from "@/lib/org-wallets/constants";

const ORG = "org_1";
const WORKFLOW = { id: "wf1", name: "Payroll", organizationId: ORG, nodes: [] };
const context = { params: Promise.resolve({ workflowId: "wf1" }) };
const VIEW = { workflowId: "wf1", walletId: "a1", wallets: [] };

function put(body: Record<string, unknown>): Request {
  return new Request("http://localhost/x", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID = { walletId: "b2", fallbackWalletId: "c3", code: "123456" };

beforeEach(() => {
  vi.clearAllMocks();
  m.twoFactor = true;
  m.getSession.mockResolvedValue({
    user: { id: "u1" },
    session: { activeOrganizationId: ORG },
  });
  m.getOrgRole.mockResolvedValue("admin");
  m.loadWalletWorkflow.mockResolvedValue(WORKFLOW);
  m.checkWorkflowWalletChange.mockResolvedValue({
    ok: true,
    primaryWalletId: "a1",
    current: { walletId: "a1", fallbackWalletId: null },
    changed: true,
  });
  m.workflowWalletView.mockResolvedValue(VIEW);
  m.authorizeAction.mockResolvedValue({ ok: true });
  m.getDualAuthContext.mockResolvedValue({
    userId: "u1",
    organizationId: ORG,
    authMethod: "session",
  });
});

describe("PUT /api/workflows/:workflowId/wallet", () => {
  it("saves and audits after the step-up check", async () => {
    const response = await PUT(put(VALID), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ changed: true });
    expect(m.authorizeAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: STEP_UP_ACTIONS.workflowWalletSet,
        roleFloor: "admin",
        body: { code: "123456", signature: undefined },
      })
    );
    expect(m.saveWorkflowWalletSetting).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "wf1",
        walletId: "b2",
        fallbackWalletId: "c3",
        primaryWalletId: "a1",
        setByUserId: "u1",
      })
    );
    expect(m.workflowWalletDetails).toHaveBeenCalledWith(
      expect.objectContaining({ id: "wf1", organizationName: "Acme" }),
      [],
      { walletId: "b2", fallbackWalletId: "c3" }
    );
    expect(m.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: WALLET_AUDIT_ACTION.WORKFLOW_WALLET_CHANGED,
        resourceType: "workflow",
        resourceId: "wf1",
        before: { walletId: "a1", fallbackWalletId: null },
        after: { walletId: "b2", fallbackWalletId: "c3" },
      })
    );
  });

  it("refuses without a session", async () => {
    m.getSession.mockResolvedValue(null);
    expect((await PUT(put(VALID), context)).status).toBe(401);
    expect(m.saveWorkflowWalletSetting).not.toHaveBeenCalled();
  });

  it("answers 404 for another org's workflow and for non-members", async () => {
    m.loadWalletWorkflow.mockResolvedValue({
      ...WORKFLOW,
      organizationId: "x",
    });
    expect((await PUT(put(VALID), context)).status).toBe(404);
    m.loadWalletWorkflow.mockResolvedValue(WORKFLOW);
    m.getOrgRole.mockResolvedValue(null);
    expect((await PUT(put(VALID), context)).status).toBe(404);
    expect(m.saveWorkflowWalletSetting).not.toHaveBeenCalled();
  });

  it("refuses members who are not owners or admins", async () => {
    m.getOrgRole.mockResolvedValue("member");
    const response = await PUT(put(VALID), context);
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe(WALLET_ERROR.NOT_MANAGER);
  });

  it("refuses a body without a wallet id or with a bad fallback", async () => {
    expect((await PUT(put({ fallbackWalletId: null }), context)).status).toBe(
      400
    );
    expect(
      (await PUT(put({ walletId: "b2", fallbackWalletId: 5 }), context)).status
    ).toBe(400);
    expect(m.checkWorkflowWalletChange).not.toHaveBeenCalled();
  });

  it("passes on a policy refusal before asking for a code", async () => {
    m.checkWorkflowWalletChange.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.SAFE_SENDER,
      message: "Safe",
    });
    const response = await PUT(put(VALID), context);
    expect(response.status).toBe(409);
    expect(m.authorizeAction).not.toHaveBeenCalled();
  });

  it("answers a session waiting on its second factor before any wallet check", async () => {
    m.getSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: ORG, requiresMfa: true },
    });
    const response = await PUT(put(VALID), context);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "mfa_pending" });
    expect(m.checkWorkflowWalletChange).not.toHaveBeenCalled();
  });

  it("asks nothing and saves nothing when nothing changes", async () => {
    m.checkWorkflowWalletChange.mockResolvedValue({
      ok: true,
      primaryWalletId: "a1",
      current: { walletId: "b2", fallbackWalletId: "c3" },
      changed: false,
    });
    const response = await PUT(put(VALID), context);
    expect(await response.json()).toMatchObject({ changed: false });
    expect(m.authorizeAction).not.toHaveBeenCalled();
    expect(m.saveWorkflowWalletSetting).not.toHaveBeenCalled();
  });

  it("needs an authenticator, and stops when the step-up check fails", async () => {
    m.twoFactor = false;
    expect((await PUT(put(VALID), context)).status).toBe(403);
    m.twoFactor = true;
    m.authorizeAction.mockResolvedValue({
      ok: false,
      response: NextResponse.json({}, { status: 401 }),
    });
    expect((await PUT(put(VALID), context)).status).toBe(401);
    expect(m.saveWorkflowWalletSetting).not.toHaveBeenCalled();
  });
});

describe("PUT /api/workflows/:workflowId/wallet with check", () => {
  const CHECK = { walletId: "b2", fallbackWalletId: "c3", check: true };

  it("answers the notice and saves nothing, with no code asked", async () => {
    m.checkWorkflowWalletChange.mockResolvedValue({
      ok: true,
      primaryWalletId: "a1",
      current: { walletId: "a1", fallbackWalletId: null },
      changed: true,
      notice:
        "Steps on the default Web3 Connection will send from this wallet.",
    });
    const response = await PUT(put(CHECK), context);
    expect(await response.json()).toEqual({
      workflowId: "wf1",
      walletId: "b2",
      fallbackWalletId: "c3",
      changed: true,
      checked: true,
      notice:
        "Steps on the default Web3 Connection will send from this wallet.",
    });
    expect(m.authorizeAction).not.toHaveBeenCalled();
    expect(m.saveWorkflowWalletSetting).not.toHaveBeenCalled();
    expect(m.recordAuditEvent).not.toHaveBeenCalled();
  });

  it("still says a missing authenticator and a refused change", async () => {
    m.twoFactor = false;
    const missing = await PUT(put(CHECK), context);
    expect(await missing.json()).toMatchObject({ code: "mfa_not_enrolled" });
    m.twoFactor = true;
    m.checkWorkflowWalletChange.mockResolvedValue({
      ok: false,
      code: "safe_sender",
      message: "A step sends from a Safe.",
    });
    const refused = await PUT(put(CHECK), context);
    expect(await refused.json()).toMatchObject({ code: "safe_sender" });
    expect(m.saveWorkflowWalletSetting).not.toHaveBeenCalled();
  });

  it("saves only for check: true exactly", async () => {
    await PUT(put({ ...VALID, check: "true" }), context);
    expect(m.saveWorkflowWalletSetting).toHaveBeenCalled();
  });
});

describe("GET /api/workflows/:workflowId/wallet", () => {
  const get = () => GET(new Request("http://localhost/x"), context);

  it("shows any member the setting; only managers in the browser may change it", async () => {
    m.getOrgRole.mockResolvedValue("member");
    expect((await get()).status).toBe(200);
    expect(m.workflowWalletView).toHaveBeenLastCalledWith(WORKFLOW, false);
    m.getOrgRole.mockResolvedValue("owner");
    await get();
    expect(m.workflowWalletView).toHaveBeenLastCalledWith(WORKFLOW, true);
    m.getDualAuthContext.mockResolvedValue({
      userId: null,
      organizationId: ORG,
      authMethod: "api-key",
    });
    await get();
    expect(m.workflowWalletView).toHaveBeenLastCalledWith(WORKFLOW, false);
  });

  it("answers 404 to another org's token and session", async () => {
    m.getDualAuthContext.mockResolvedValue({
      userId: null,
      organizationId: "other",
      authMethod: "api-key",
    });
    expect((await get()).status).toBe(404);
    m.getDualAuthContext.mockResolvedValue({
      userId: "u1",
      organizationId: "other",
      authMethod: "session",
    });
    expect((await get()).status).toBe(404);
  });
});
