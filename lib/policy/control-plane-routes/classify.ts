import { ArnSegment } from "../arn";
import type { Capability } from "../capabilities";
import type { HttpMutation, ResourceRef, RouteGovernance } from "./types";

export const governed = (
  capability: Capability,
  resource?: ResourceRef
): RouteGovernance => ({ kind: "governed", capability, resource });

/** A route that creates an object of `type`, which has no id until it exists. */
export const creates = (
  capability: Capability,
  type: ArnSegment
): RouteGovernance => ({ kind: "governed", capability, creates: type });

export const unmapped = (reason: string): RouteGovernance => ({
  kind: "unmapped",
  reason,
});

export const ungoverned = (reason: string): RouteGovernance => ({
  kind: "ungoverned",
  reason,
});

/**
 * The 404 handler, which serves only paths no route file claims.
 *
 * It is classified so the coverage test stays exhaustive, and excluded from
 * matching so it can never stand in for a route nobody classified. Without
 * that exclusion every unlisted route would resolve here and read as
 * deliberately ungoverned, which is the exact failure this manifest exists to
 * make impossible.
 */
export const unroutable = (reason: string): RouteGovernance => ({
  kind: "unroutable",
  reason,
});

/** Applies to every mutating method the route exports. */
export const all = (
  g: RouteGovernance
): Partial<Record<HttpMutation, RouteGovernance>> => ({
  POST: g,
  PATCH: g,
  PUT: g,
  DELETE: g,
});

export const workflowRef: ResourceRef = {
  type: ArnSegment.WORKFLOW,
  param: "workflowId",
};
