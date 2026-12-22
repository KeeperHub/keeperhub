import "server-only";

// Server-only helpers that bridge the feature registry with org plan lookup.
// Pure check functions live in ./check.ts so the client can reuse them.

import { isBillingEnabled } from "@/lib/billing/feature-flag";
import { getOrgPlan } from "@/lib/billing/plans-server";
import { isFeatureEnabled } from "./check";
import type { FeatureId, WorkflowNodeRef } from "./types";
import { validateWorkflowFeatures } from "./workflow-validator";

// Billing off (self-hosted, local dev): every feature is on, as in
// /api/features and the executor feature guard. Both helpers follow it.
export async function isFeatureEnabledForOrg(
  featureId: FeatureId,
  organizationId: string
): Promise<boolean> {
  if (!isBillingEnabled()) {
    return true;
  }
  const plan = await getOrgPlan(organizationId);
  return isFeatureEnabled(featureId, plan);
}

export async function validateWorkflowFeaturesForOrg(
  nodes: readonly WorkflowNodeRef[],
  organizationId: string
): Promise<ReturnType<typeof validateWorkflowFeatures>> {
  if (!isBillingEnabled()) {
    return [];
  }
  const plan = await getOrgPlan(organizationId);
  return validateWorkflowFeatures(nodes, plan);
}
