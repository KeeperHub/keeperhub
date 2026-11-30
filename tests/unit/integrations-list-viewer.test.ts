import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  getDualAuthContext: vi.fn(),
  ensureWalletIntegration: vi.fn(),
  getIntegrations: vi.fn(),
  isOrgViewer: vi.fn(),
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: mocks.getDualAuthContext,
}));

vi.mock("@/lib/db/integrations", () => ({
  createIntegration: vi.fn(),
  ensureWalletIntegration: mocks.ensureWalletIntegration,
  getIntegrations: mocks.getIntegrations,
}));

vi.mock("@/lib/security/org-role", () => ({
  isOrgViewer: mocks.isOrgViewer,
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "DATABASE" },
  logSystemError: vi.fn(),
}));

import { GET } from "@/app/api/integrations/route";

function listRequest(): Request {
  return new Request("http://localhost:3000/api/integrations", {
    headers: { authorization: "Bearer kh_test" },
  });
}

describe("GET /api/integrations wallet repair", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDualAuthContext.mockResolvedValue({
      userId: "user-1",
      organizationId: "org-1",
      authMethod: "api-key",
      apiKeyId: "key-1",
      isAnonymous: false,
    });
    mocks.getIntegrations.mockResolvedValue([]);
  });

  it("lists without writing when the caller is a viewer", async () => {
    mocks.isOrgViewer.mockResolvedValue(true);

    const response = await GET(listRequest());

    expect(response.status).toBe(200);
    expect(mocks.isOrgViewer).toHaveBeenCalledWith("user-1", "org-1");
    expect(mocks.ensureWalletIntegration).not.toHaveBeenCalled();
  });

  it("repairs the wallet integration for a member", async () => {
    mocks.isOrgViewer.mockResolvedValue(false);

    const response = await GET(listRequest());

    expect(response.status).toBe(200);
    expect(mocks.ensureWalletIntegration).toHaveBeenCalledWith(
      "user-1",
      "org-1"
    );
  });
});
