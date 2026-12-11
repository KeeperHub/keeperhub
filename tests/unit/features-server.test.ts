import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockGetOrgPlan = vi.fn();
vi.mock("@/lib/billing/plans-server", () => ({
  getOrgPlan: (...args: unknown[]) => mockGetOrgPlan(...args),
}));

import {
  isFeatureEnabledForOrg,
  validateWorkflowFeaturesForOrg,
} from "@/lib/features/server";

// Pro and up: what the digest routes check.
const PAID_FEATURE = "notifications.execution-digest";
// Gated for the free plan.
const GATED_NODES = [{ id: "n1", actionType: "code/run-code" }];

describe("org feature checks", () => {
  const original = process.env.NEXT_PUBLIC_BILLING_ENABLED;

  beforeEach(() => {
    mockGetOrgPlan.mockReset();
    mockGetOrgPlan.mockResolvedValue("free");
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env.NEXT_PUBLIC_BILLING_ENABLED;
    } else {
      process.env.NEXT_PUBLIC_BILLING_ENABLED = original;
    }
  });

  it("turns every feature on when billing is off, without reading the plan", async () => {
    process.env.NEXT_PUBLIC_BILLING_ENABLED = "false";
    await expect(isFeatureEnabledForOrg(PAID_FEATURE, "org_1")).resolves.toBe(
      true
    );
    expect(mockGetOrgPlan).not.toHaveBeenCalled();
  });

  it("checks the org's plan when billing is on", async () => {
    process.env.NEXT_PUBLIC_BILLING_ENABLED = "true";
    await expect(isFeatureEnabledForOrg(PAID_FEATURE, "org_1")).resolves.toBe(
      false
    );
    mockGetOrgPlan.mockResolvedValue("enterprise");
    await expect(isFeatureEnabledForOrg(PAID_FEATURE, "org_1")).resolves.toBe(
      true
    );
    expect(mockGetOrgPlan).toHaveBeenCalledWith("org_1");
  });

  it("reports no workflow violations when billing is off", async () => {
    process.env.NEXT_PUBLIC_BILLING_ENABLED = "false";
    await expect(
      validateWorkflowFeaturesForOrg(GATED_NODES, "org_1")
    ).resolves.toEqual([]);
    expect(mockGetOrgPlan).not.toHaveBeenCalled();
  });

  it("reports workflow violations for the org's plan when billing is on", async () => {
    process.env.NEXT_PUBLIC_BILLING_ENABLED = "true";
    const violations = await validateWorkflowFeaturesForOrg(
      GATED_NODES,
      "org_1"
    );
    expect(violations).toHaveLength(1);
  });
});
