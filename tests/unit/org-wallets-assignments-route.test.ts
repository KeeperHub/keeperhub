import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const m = vi.hoisted(() => ({
  getDualAuthContext: vi.fn(),
  getOrgRole: vi.fn(async (): Promise<string | null> => "owner"),
  findPrimaryWallet: vi.fn(),
  listOrgWallets: vi.fn(),
  listWorkflowWalletAssignments: vi.fn(),
  checkMultiWalletPlan: vi.fn(),
  hasSenderSafe: vi.fn(async () => false),
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: m.getDualAuthContext,
}));
vi.mock("@/lib/security/org-role", () => ({ getOrgRole: m.getOrgRole }));
vi.mock("@/lib/org-wallets/policy", () => ({
  checkMultiWalletPlan: m.checkMultiWalletPlan,
}));
vi.mock("@/lib/org-wallets/repository", () => ({
  findPrimaryWallet: m.findPrimaryWallet,
  listOrgWallets: m.listOrgWallets,
  listWorkflowWalletAssignments: m.listWorkflowWalletAssignments,
  hasSenderSafe: m.hasSenderSafe,
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "db" },
  logSystemError: vi.fn(),
}));

import { GET } from "@/app/api/organizations/[organizationId]/wallets/assignments/route";

const ORG = "org_1";
const context = { params: Promise.resolve({ organizationId: ORG }) };
const request = (): Request =>
  new Request(`http://localhost/api/organizations/${ORG}/wallets/assignments`);
const ROW = {
  workflowId: "wf1",
  name: "Payroll",
  enabled: true,
  deactivatedAt: null,
  walletId: "a1",
  fallbackWalletId: null,
  triggerType: "Schedule",
  lastRunWalletId: null,
  lastRunUsedFallback: false,
  lastRunFallbackChainIds: [],
};

function session(): void {
  m.getDualAuthContext.mockResolvedValue({
    authMethod: "session",
    userId: "u1",
    organizationId: ORG,
  });
}

async function body(): Promise<Record<string, unknown>> {
  const response = await GET(request(), context);
  return { status: response.status, ...(await response.json()) };
}

describe("GET /api/organizations/:id/wallets/assignments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    session();
    m.getOrgRole.mockResolvedValue("owner");
    m.findPrimaryWallet.mockResolvedValue({ id: "a1" });
    m.listWorkflowWalletAssignments.mockResolvedValue([ROW]);
    m.listOrgWallets.mockResolvedValue([
      {
        id: "a1",
        label: "Primary",
        address: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
        isPrimary: true,
        email: "owner@example.com",
      },
    ]);
    m.checkMultiWalletPlan.mockResolvedValue({ ok: true });
  });

  it("lists the rows and the wallets, checksummed and without emails", async () => {
    const result = await body();
    expect(result).toMatchObject({
      status: 200,
      assignments: [ROW],
      canChange: true,
      choicesOpen: true,
      planState: "open",
      safeSender: false,
    });
    expect(result.wallets).toEqual([
      {
        id: "a1",
        label: "Primary",
        address: "0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD",
        isPrimary: true,
      },
    ]);
  });

  it("lets owners and admins in the browser change, and no one else", async () => {
    m.getOrgRole.mockResolvedValue("admin");
    expect(await body()).toMatchObject({ canChange: true });
    m.getOrgRole.mockResolvedValue("member");
    expect(await body()).toMatchObject({ status: 200, canChange: false });
    m.getDualAuthContext.mockResolvedValue({
      authMethod: "api-key",
      userId: "u1",
      organizationId: ORG,
    });
    expect(await body()).toMatchObject({ status: 200, canChange: false });
  });

  it("offers no change while another org is the session's active one", async () => {
    m.getDualAuthContext.mockResolvedValue({
      authMethod: "session",
      userId: "u1",
      organizationId: "org_other",
    });
    expect(await body()).toMatchObject({ status: 200, canChange: false });
  });

  it("says when the org sends from a Safe", async () => {
    m.hasSenderSafe.mockResolvedValueOnce(true);
    expect(await body()).toMatchObject({ safeSender: true });
  });

  it("closes the choices off the plan, and is empty with no wallet yet", async () => {
    m.checkMultiWalletPlan.mockResolvedValue({
      ok: false,
      code: "not_enterprise",
    });
    expect(await body()).toMatchObject({
      choicesOpen: false,
      planState: "locked",
    });
    m.checkMultiWalletPlan.mockResolvedValue({
      ok: false,
      code: "plan_unknown",
    });
    expect(await body()).toMatchObject({
      choicesOpen: false,
      planState: "unknown",
    });
    m.findPrimaryWallet.mockResolvedValue(null);
    expect(await body()).toMatchObject({
      assignments: [],
      wallets: [],
      choicesOpen: false,
    });
  });

  it("refuses a non-member and another org's token", async () => {
    m.getOrgRole.mockResolvedValue(null);
    expect(await body()).toMatchObject({ status: 403 });
    m.getDualAuthContext.mockResolvedValue({
      authMethod: "api-key",
      userId: null,
      organizationId: "org_other",
    });
    expect(await body()).toMatchObject({ status: 403 });
    expect(m.listWorkflowWalletAssignments).not.toHaveBeenCalled();
  });
});
