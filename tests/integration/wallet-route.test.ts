import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

const mockGetSession = vi.fn();
const mockGetActiveMember = vi.fn();

vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      getActiveMember: (...args: unknown[]) => mockGetActiveMember(...args),
    },
  },
}));

const mockGetActiveOrgId = vi.fn();
const mockGetDualAuthContext = vi.fn();

vi.mock("@/lib/middleware/org-context", () => ({
  getActiveOrgId: (...args: unknown[]) => mockGetActiveOrgId(...args),
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: (...args: unknown[]) => mockGetDualAuthContext(...args),
  auditFromAuth: (ctx: unknown): Record<string, string> => {
    if (ctx && typeof ctx === "object" && "error" in ctx) {
      return { authMethod: "unknown" };
    }
    const c = ctx as { authMethod: string; apiKeyId?: string | null };
    return c.apiKeyId
      ? { authMethod: c.authMethod, apiKeyId: c.apiKeyId }
      : { authMethod: c.authMethod };
  },
  UNAUTHENTICATED_AUDIT: { authMethod: "unknown" },
}));

const mockFindPrimaryWallet = vi.fn();
const mockHasPrimaryWallet = vi.fn();

vi.mock("@/lib/org-wallets/repository", () => ({
  findPrimaryWallet: (...args: unknown[]) => mockFindPrimaryWallet(...args),
  hasPrimaryWallet: (...args: unknown[]) => mockHasPrimaryWallet(...args),
  listOrgWallets: async () => [],
}));

const mockProvision = vi.fn();
vi.mock("@/lib/turnkey/provision-org-wallet", async (importOriginal) => ({
  // The real class, so the route's instanceof check is what gets tested.
  PrimaryWalletRaceError: (
    await importOriginal<typeof import("@/lib/turnkey/provision-org-wallet")>()
  ).PrimaryWalletRaceError,
  provisionOrganizationWallet: (...args: unknown[]) => mockProvision(...args),
}));

vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: vi.fn(),
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { EXTERNAL_SERVICE: "EXTERNAL_SERVICE", DATABASE: "DATABASE" },
  logSystemError: vi.fn(),
}));

vi.mock("@/lib/turnkey/turnkey-client", () => ({
  createTurnkeyWallet: vi.fn(),
}));

vi.mock("@/lib/db/integrations", () => ({
  createIntegration: vi.fn(),
}));

import { GET, POST } from "@/app/api/user/wallet/route";

const CREATOR_ID = "user-creator";
const OTHER_USER_ID = "user-other";
const ORG_ID = "org-1";

function buildWalletRow(userId: string | null): Record<string, unknown> {
  return {
    id: "wallet-1",
    userId,
    organizationId: ORG_ID,
    email: "vault@example.com",
    walletAddress: "0x0000000000000000000000000000000000000001",
    turnkeySubOrgId: "tk-sub-org-id",
    turnkeyWalletId: "tk-wallet-id",
    createdAt: new Date("2026-01-01"),
    isActive: true,
  };
}

function createGetRequest(): Request {
  return new Request("http://localhost/api/user/wallet", { method: "GET" });
}

describe("GET /api/user/wallet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindPrimaryWallet.mockReset();
  });

  it("returns 401 when there is no auth context", async () => {
    mockGetDualAuthContext.mockResolvedValue({
      error: "Unauthorized",
      status: 401,
    });
    const res = await GET(createGetRequest());
    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data.error).toBe("Unauthorized");
  });

  it("returns isOwner: true for the wallet creator", async () => {
    mockGetDualAuthContext.mockResolvedValue({
      userId: CREATOR_ID,
      organizationId: ORG_ID,
      authMethod: "session",
      apiKeyId: null,
    });
    mockFindPrimaryWallet.mockResolvedValueOnce(buildWalletRow(CREATOR_ID));

    const res = await GET(createGetRequest());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.hasWallet).toBe(true);
    expect(data.isOwner).toBe(true);
    expect(data.wallets).toEqual([]);
  });

  it("returns isOwner: false for members who did not create the wallet", async () => {
    mockGetDualAuthContext.mockResolvedValue({
      userId: OTHER_USER_ID,
      organizationId: ORG_ID,
      authMethod: "session",
      apiKeyId: null,
    });
    mockFindPrimaryWallet.mockResolvedValueOnce(buildWalletRow(CREATOR_ID));

    const res = await GET(createGetRequest());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.hasWallet).toBe(true);
    expect(data.isOwner).toBe(false);
  });

  it("returns isOwner: false for an API-key caller (key export remains session-only)", async () => {
    mockGetDualAuthContext.mockResolvedValue({
      userId: null,
      organizationId: ORG_ID,
      authMethod: "api-key",
      apiKeyId: "key-1",
    });
    mockFindPrimaryWallet.mockResolvedValueOnce(buildWalletRow(CREATOR_ID));

    const res = await GET(createGetRequest());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.hasWallet).toBe(true);
    expect(data.isOwner).toBe(false);
  });
});

describe("GET /api/user/wallet, creator deleted", () => {
  it("reports nobody as the export-key owner", async () => {
    mockGetDualAuthContext.mockResolvedValue({
      userId: CREATOR_ID,
      organizationId: ORG_ID,
      authMethod: "session",
      apiKeyId: null,
    });
    mockFindPrimaryWallet.mockResolvedValueOnce(buildWalletRow(null));

    const data = await (await GET(createGetRequest())).json();
    expect(data.hasWallet).toBe(true);
    expect(data.isOwner).toBe(false);
    expect(mockFindPrimaryWallet).toHaveBeenCalledWith(ORG_ID);
  });
});

describe("POST /api/user/wallet", () => {
  function createPostRequest(): Request {
    return new Request("http://localhost/api/user/wallet", {
      method: "POST",
      body: JSON.stringify({ email: "vault@example.com" }),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({
      user: { id: CREATOR_ID, email: "owner@example.com" },
    });
    mockGetActiveOrgId.mockReturnValue(ORG_ID);
    mockGetActiveMember.mockResolvedValue({ role: "owner" });
  });

  it("refuses when the organization already has its primary wallet", async () => {
    mockHasPrimaryWallet.mockResolvedValue(true);

    const res = await POST(createPostRequest());

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "A wallet already exists for this organization"
    );
    expect(mockHasPrimaryWallet).toHaveBeenCalledWith(ORG_ID);
    expect(mockProvision).not.toHaveBeenCalled();
  });

  it("provisions when the organization has no primary wallet", async () => {
    mockHasPrimaryWallet.mockResolvedValue(false);
    mockProvision.mockResolvedValue({
      created: true,
      walletAddress: "0x0000000000000000000000000000000000000001",
      solanaAddress: null,
      walletId: "tk-wallet-id",
      subOrgId: "tk-sub-org-id",
    });

    const res = await POST(createPostRequest());

    expect(res.status).toBe(200);
    expect(mockProvision).toHaveBeenCalledWith({
      userId: CREATOR_ID,
      organizationId: ORG_ID,
      email: "vault@example.com",
    });
  });

  it("answers 409 when a concurrent provision won but its wallet was not read back", async () => {
    const { PrimaryWalletRaceError } = await import(
      "@/lib/turnkey/provision-org-wallet"
    );
    mockHasPrimaryWallet.mockResolvedValue(false);
    mockProvision.mockRejectedValue(new PrimaryWalletRaceError());

    const res = await POST(createPostRequest());

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(
      "A wallet already exists for this organization"
    );
  });
});

describe("DELETE /api/user/wallet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Deleting the row would cut KeeperHub off from the wallet and its funds.
  it("is refused with 410 and reads nothing", async () => {
    const { DELETE } = await import("@/app/api/user/wallet/route");

    const res = DELETE();

    expect(res.status).toBe(410);
    const body = await res.json();
    expect(body.code).toBe("wallet_delete_unsupported");
    expect(body.error).toContain("not supported");
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockFindPrimaryWallet).not.toHaveBeenCalled();
  });
});
