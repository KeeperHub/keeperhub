/**
 * Integration Tests for GET /api/integrations/[integrationId]
 *
 * Tests the wallet address enrichment for web3 integrations (KEEP-197).
 * Verifies:
 * - Web3 integrations include full checksummed walletAddress
 * - Non-web3 integrations omit walletAddress
 * - Missing wallet row returns 200 without walletAddress (no 500)
 * - Truncated name field preserved for backward compatibility
 * - 404 when integration not found
 *
 * Run with: pnpm vitest tests/integration/integration-id-route.test.ts
 */

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetIntegration, mockToChecksumAddress, mockListOrgWallets } =
  vi.hoisted(() => ({
    mockGetIntegration: vi.fn(),
    mockToChecksumAddress: vi.fn(
      (addr: string) => `0xChecksummed_${addr.slice(2)}`
    ),
    mockListOrgWallets: vi.fn(),
  }));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/db/integrations", () => ({
  getIntegration: mockGetIntegration,
}));

vi.mock("@/lib/integrations/authorization", () => ({
  canCallerSeeIntegration: vi.fn(() => Promise.resolve(true)),
  isIntegrationCreatorDeactivated: vi.fn(() => Promise.resolve(false)),
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: vi.fn(() =>
    Promise.resolve({ userId: "user-1", organizationId: "org-1" })
  ),
}));

vi.mock("@/lib/address-utils", () => ({
  toChecksumAddress: mockToChecksumAddress,
}));

vi.mock("@/lib/org-wallets/repository", () => ({
  listOrgWallets: mockListOrgWallets,
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "DATABASE", VALIDATION: "VALIDATION" },
  logSystemError: vi.fn(),
  logSecurityEvent: vi.fn(),
  logUserError: vi.fn(),
}));

import { GET } from "@/app/api/integrations/[integrationId]/route";

const mockWeb3Integration = {
  id: "int-1",
  userId: "user-1",
  name: "0x6F10...f3D9",
  type: "web3",
  config: {},
  isManaged: false,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

const mockDatabaseIntegration = {
  id: "int-2",
  userId: "user-1",
  name: "My Postgres",
  type: "database",
  config: {},
  isManaged: false,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

const WALLET_ADDRESS = "0x6f1079a15eaf5e2fbb3a29d3c9e6e24e11a6f3d9";

function createRequest(path: string): NextRequest {
  return new NextRequest(new URL(path, "http://localhost:3000"));
}

describe("GET /api/integrations/[integrationId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListOrgWallets.mockResolvedValue([]);
  });

  it("returns walletAddress for web3 integration", async () => {
    mockGetIntegration.mockResolvedValue(mockWeb3Integration);
    mockListOrgWallets.mockResolvedValue([
      {
        id: "w-1",
        label: "Primary",
        address: WALLET_ADDRESS,
        isPrimary: true,
        emailMasked: null,
        email: null,
        canSend: true,
        createdAt: new Date(),
      },
    ]);

    const response = await GET(createRequest("/api/integrations/int-1"), {
      params: Promise.resolve({ integrationId: "int-1" }),
    });
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.walletAddress).toBeDefined();
    expect(data.walletAddress).toContain("0xChecksummed_");
    expect(data.name).toBe("0x6F10...f3D9");
    expect(mockListOrgWallets).toHaveBeenCalledWith("org-1");
  });

  it("lists every wallet of the org for a web3 integration, without emails", async () => {
    mockGetIntegration.mockResolvedValue(mockWeb3Integration);
    mockListOrgWallets.mockResolvedValue([
      {
        id: "w-1",
        label: "Primary",
        address: "0xaaaa",
        isPrimary: true,
        emailMasked: "a***@x.test",
        email: null,
        canSend: true,
        createdAt: new Date(0),
      },
      {
        id: "w-2",
        label: "Payroll",
        address: "0xbbbb",
        isPrimary: false,
        emailMasked: "b***@x.test",
        email: null,
        canSend: false,
        createdAt: new Date(0),
      },
    ]);

    const response = await GET(createRequest("/api/integrations/int-1"), {
      params: Promise.resolve({ integrationId: "int-1" }),
    });

    expect((await response.json()).wallets).toEqual([
      {
        id: "w-1",
        label: "Primary",
        address: "0xChecksummed_aaaa",
        isPrimary: true,
      },
      {
        id: "w-2",
        label: "Payroll",
        address: "0xChecksummed_bbbb",
        isPrimary: false,
      },
    ]);
  });

  it("omits walletAddress for non-web3 integration", async () => {
    mockGetIntegration.mockResolvedValue(mockDatabaseIntegration);

    const response = await GET(createRequest("/api/integrations/int-2"), {
      params: Promise.resolve({ integrationId: "int-2" }),
    });
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.walletAddress).toBeUndefined();
    expect(data.name).toBe("My Postgres");
  });

  it("omits walletAddress when wallet row not found", async () => {
    mockGetIntegration.mockResolvedValue(mockWeb3Integration);

    const response = await GET(createRequest("/api/integrations/int-1"), {
      params: Promise.resolve({ integrationId: "int-1" }),
    });
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.walletAddress).toBeUndefined();
  });

  it("returns 404 when integration not found", async () => {
    mockGetIntegration.mockResolvedValue(null);

    const response = await GET(createRequest("/api/integrations/int-999"), {
      params: Promise.resolve({ integrationId: "int-999" }),
    });
    const data = await response.json();

    expect(response.status).toBe(404);
    expect(data.error).toBe("Integration not found");
  });

  it("never returns a stored credential in the response", async () => {
    mockGetIntegration.mockResolvedValue({
      ...mockDatabaseIntegration,
      id: "int-3",
      type: "discord",
      config: { webhookUrl: "https://discord.com/api/webhooks/secret" },
    });

    const response = await GET(createRequest("/api/integrations/int-3"), {
      params: Promise.resolve({ integrationId: "int-3" }),
    });
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.config).toEqual({});
    expect(JSON.stringify(data)).not.toContain("secret");
  });

  it("walletAddress is checksummed from lowercase storage form", async () => {
    mockGetIntegration.mockResolvedValue(mockWeb3Integration);
    mockListOrgWallets.mockResolvedValue([
      {
        id: "w-1",
        label: "Primary",
        address: WALLET_ADDRESS,
        isPrimary: true,
        emailMasked: null,
        email: null,
        canSend: true,
        createdAt: new Date(),
      },
    ]);

    const response = await GET(createRequest("/api/integrations/int-1"), {
      params: Promise.resolve({ integrationId: "int-1" }),
    });
    const data = await response.json();

    expect(mockToChecksumAddress).toHaveBeenCalledWith(
      "0x6f1079a15eaf5e2fbb3a29d3c9e6e24e11a6f3d9"
    );
    expect(data.walletAddress).toBe(
      "0xChecksummed_6f1079a15eaf5e2fbb3a29d3c9e6e24e11a6f3d9"
    );
  });
});
