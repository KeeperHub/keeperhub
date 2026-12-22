import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockGetSession = vi.fn();
vi.mock("@/lib/auth", () => ({
  auth: {
    api: { getSession: (...args: unknown[]) => mockGetSession(...args) },
  },
}));

vi.mock("@/lib/middleware/org-context", () => ({
  getActiveOrgId: () => ORG_ID,
}));

const mockAuthorize = vi.fn();
vi.mock("@/lib/middleware/authorize-action", () => ({
  authorizeAction: (args: unknown) => mockAuthorize(args),
}));

vi.mock("@/app/api/user/wallet/export-key/_lib/rate-limit", () => ({
  checkVerifyRateLimit: () => ({ allowed: true }),
}));

const mockFindPrimaryWallet = vi.fn();
const mockFindWalletRow = vi.fn();
vi.mock("@/lib/org-wallets/repository", () => ({
  findPrimaryWallet: (...args: unknown[]) => mockFindPrimaryWallet(...args),
  findActiveWalletRow: (...args: unknown[]) => mockFindWalletRow(...args),
}));

const mockExport = vi.fn();
vi.mock("@/lib/turnkey/turnkey-client", () => ({
  exportTurnkeyPrivateKey: (...args: unknown[]) => mockExport(...args),
}));

vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: vi.fn(),
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { EXTERNAL_SERVICE: "EXTERNAL_SERVICE" },
  logSystemError: vi.fn(),
}));

import { POST } from "@/app/api/user/wallet/export-key/verify/route";

const ORG_ID = "org-1";
const CALLER_ID = "user-owner";
const ADDRESS = "0x0000000000000000000000000000000000000001";

function wallet(userId: string | null): Record<string, unknown> {
  return {
    id: "wallet-1",
    userId,
    organizationId: ORG_ID,
    walletAddress: ADDRESS,
    turnkeySubOrgId: "tk-sub-org",
    solanaAddress: null,
  };
}

function verify(extra: Record<string, unknown> = {}): Promise<Response> {
  return POST(
    new Request("http://localhost/api/user/wallet/export-key/verify", {
      method: "POST",
      body: JSON.stringify({ code: "123456", ...extra }),
    })
  );
}

describe("POST /api/user/wallet/export-key/verify", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({ user: { id: CALLER_ID } });
    mockExport.mockResolvedValue("0xkey");
    // Like the real check for an owner: the route's refusal, else allowed.
    mockAuthorize.mockImplementation((args: { refusal?: Response }) =>
      Promise.resolve(
        args.refusal ? { ok: false, response: args.refusal } : { ok: true }
      )
    );
  });

  it("refuses another owner through the check, before any code is used", async () => {
    mockFindPrimaryWallet.mockResolvedValue(wallet("user-other"));

    expect((await verify()).status).toBe(403);
    expect(mockAuthorize.mock.calls[0]?.[0].refusal).toBeDefined();
    expect(mockExport).not.toHaveBeenCalled();
  });

  it("answers a wrong walletId through the check, before any code is used", async () => {
    mockFindWalletRow.mockResolvedValue(null);

    const res = await verify({ walletId: "gone" });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "wallet_not_found" });
    expect(mockAuthorize.mock.calls[0]?.[0].refusal).toBeDefined();
    expect(mockExport).not.toHaveBeenCalled();
  });

  it("exports the key of the org's primary wallet for its creator", async () => {
    mockFindPrimaryWallet.mockResolvedValue(wallet(CALLER_ID));

    const res = await verify();

    expect(res.status).toBe(200);
    expect(mockFindPrimaryWallet).toHaveBeenCalledWith(ORG_ID);
    expect(mockExport).toHaveBeenCalledWith("tk-sub-org", ADDRESS, "evm");
  });

  it("answers 404 when the org has no primary wallet", async () => {
    mockFindPrimaryWallet.mockResolvedValue(null);

    expect((await verify()).status).toBe(404);
    expect(mockExport).not.toHaveBeenCalled();
  });

  it("refuses a caller who did not create the wallet", async () => {
    mockFindPrimaryWallet.mockResolvedValue(wallet("user-other"));

    expect((await verify()).status).toBe(403);
    expect(mockExport).not.toHaveBeenCalled();
  });

  it("refuses everyone when the creator was deleted", async () => {
    mockFindPrimaryWallet.mockResolvedValue(wallet(null));

    expect((await verify()).status).toBe(403);
    expect(mockExport).not.toHaveBeenCalled();
  });
});
