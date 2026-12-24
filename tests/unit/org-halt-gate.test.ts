import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockIsOrgHalted, mockLogSecurityEvent } = vi.hoisted(() => ({
  mockIsOrgHalted: vi.fn(),
  mockLogSecurityEvent: vi.fn(),
}));
vi.mock("@/lib/execute/org-circuit-breaker", () => ({
  isOrgHalted: mockIsOrgHalted,
  ORG_HALTED_REASON: "breaker engaged",
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "database" },
  logSecurityEvent: mockLogSecurityEvent,
  logSystemError: vi.fn(),
}));

import { orgHaltRefusal } from "@/lib/execute/org-halt-gate";

describe("orgHaltRefusal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lets a send through while the breaker is clear", async () => {
    mockIsOrgHalted.mockResolvedValue(false);
    expect(await orgHaltRefusal("org-1", "transfer-token")).toBeUndefined();
    expect(mockLogSecurityEvent).not.toHaveBeenCalled();
  });

  it("refuses and records it while the breaker is engaged", async () => {
    mockIsOrgHalted.mockResolvedValue(true);
    expect(await orgHaltRefusal("org-1", "transfer-token")).toEqual({
      success: false,
      error: "breaker engaged",
      errorClass: "user",
      broadcastAttempted: false,
    });
    expect(mockLogSecurityEvent).toHaveBeenCalledWith(
      "org_circuit_breaker_blocked",
      { organizationId: "org-1", surface: "transfer-token" }
    );
  });

  it("refuses when the breaker cannot be read", async () => {
    mockIsOrgHalted.mockRejectedValue(new Error("db down"));
    expect(await orgHaltRefusal("org-1", "transfer-token")).toMatchObject({
      success: false,
      errorClass: "system",
      broadcastAttempted: false,
    });
  });
});
