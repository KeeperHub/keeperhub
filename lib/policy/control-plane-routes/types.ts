import type { ArnSegment } from "../arn";
import type { Capability } from "../capabilities";

/**
 * What policy makes of each mutating API route.
 *
 * A per-route check is a hole generator: the check is easy to leave out, and a
 * route without one fails open silently. So the mapping lives here instead, and
 * every mutating route must appear. `middleware.ts` refuses a mutating request
 * whose route is absent, and a test fails the build when a route file has no
 * entry, which together mean a new route cannot quietly escape governance.
 *
 * Three classifications, and the difference between the last two is the point:
 *
 * - `governed`   the action maps to a capability, so policy decides it
 * - `unmapped`   a real control-plane change with no capability in the
 *                vocabulary yet. Visible and counted rather than forgotten
 * - `ungoverned` not a control-plane change. Each says why, because "policy
 *                does not apply here" is a claim that should be reviewable
 */

export const HttpMutation = {
  POST: "POST",
  PATCH: "PATCH",
  PUT: "PUT",
  DELETE: "DELETE",
} as const;

export type HttpMutation = (typeof HttpMutation)[keyof typeof HttpMutation];

/** Where a resource id is read from, matched out of the concrete path. */
export type ResourceRef = {
  type: ArnSegment;
  /** The dynamic path segment holding the id, e.g. `workflowId`. */
  param?: string;
  /** The request-body field holding the id, for a route whose path has none. */
  bodyField?: string;
};

export type RouteGovernance =
  | {
      kind: "governed";
      capability: Capability;
      resource?: ResourceRef;
      /**
       * The type of object this route brings into existence.
       *
       * A creation has no id to name, so without this the resource fact is
       * absent and a statement scoped to `kh:workflow/*` matches nothing. The
       * gate supplies the `new` sentinel instead, which that pattern does
       * match, so "who may create a workflow" is expressible at all.
       */
      creates?: ArnSegment;
    }
  | { kind: "unmapped"; reason: string }
  | { kind: "ungoverned"; reason: string }
  | { kind: "unroutable"; reason: string };

/** A concrete path matched against a manifest pattern. */
export type RouteMatch = {
  pattern: string;
  governance: RouteGovernance;
  params: Readonly<Record<string, string>>;
};
