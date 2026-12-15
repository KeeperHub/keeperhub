import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// No settings row for any org.
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }),
  },
}));

const { keptKind } = await import(
  "@/lib/notifications/failure-alerts/constants"
);
const { DEFAULT_ORG_POLICY, loadOrgPolicy } = await import(
  "@/lib/notifications/failure-alerts/policy"
);

describe("a workflow's kinds on save", () => {
  it("keeps the stored choice when left out", () => {
    expect(keptKind(undefined, false)).toBe(false);
    expect(keptKind(undefined, true)).toBe(true);
    expect(keptKind(undefined, null)).toBeNull();
    expect(keptKind(undefined, undefined)).toBeNull();
  });

  it("follows the org on an explicit null, and takes a sent value", () => {
    expect(keptKind(null, false)).toBeNull();
    expect(keptKind(true, false)).toBe(true);
    expect(keptKind(false, null)).toBe(false);
  });
});

describe("an org with no settings row", () => {
  it("gets the defaults with no moving cutoff for System and unrecognised failures", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-12T10:00:00Z"));
      const first = await loadOrgPolicy("org_new");
      vi.setSystemTime(new Date("2026-12-12T11:00:00Z"));
      const later = await loadOrgPolicy("org_new");
      expect(first).toEqual(DEFAULT_ORG_POLICY);
      expect(later.counted.newKindsSince ?? null).toBeNull();
      expect(first.counted.system).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
