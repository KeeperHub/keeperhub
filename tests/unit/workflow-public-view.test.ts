import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockLimit, mockWhere } = vi.hoisted(() => ({
  mockLimit: vi.fn(),
  mockWhere: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: mockWhere.mockImplementation(() => ({ limit: mockLimit })),
      })),
    })),
  },
}));

vi.mock("@/lib/db/schema", () => ({
  workflows: {
    deletedAt: "deleted_at",
    deactivatedAt: "deactivated_at",
    enabled: "enabled",
  },
  organization: {
    id: "id",
    deactivatedAt: "deactivated_at",
    haltedAt: "halted_at",
  },
}));

import { isRetiredFromPublicView } from "@/lib/workflow/public-view";

describe("isRetiredFromPublicView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLimit.mockResolvedValue([{ deactivatedAt: null }]);
  });

  it("is false for a live workflow in an active org", async () => {
    await expect(
      isRetiredFromPublicView({ organizationId: "org-1" })
    ).resolves.toBe(false);
  });

  it("is true once the owning org is deactivated", async () => {
    mockLimit.mockResolvedValue([{ deactivatedAt: new Date() }]);

    await expect(
      isRetiredFromPublicView({ organizationId: "org-1" })
    ).resolves.toBe(true);
  });

  it("is true for a deactivated workflow without loading the org", async () => {
    await expect(
      isRetiredFromPublicView({
        organizationId: "org-1",
        deactivatedAt: new Date(),
      })
    ).resolves.toBe(true);
    expect(mockLimit).not.toHaveBeenCalled();
  });

  it("is true for a soft-deleted workflow", async () => {
    await expect(
      isRetiredFromPublicView({
        organizationId: "org-1",
        deletedAt: new Date(),
      })
    ).resolves.toBe(true);
  });

  it("is false when the org row is missing", async () => {
    mockLimit.mockResolvedValue([]);

    await expect(
      isRetiredFromPublicView({ organizationId: "org-1" })
    ).resolves.toBe(false);
  });
});
