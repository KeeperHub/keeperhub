import {
  getWorkflowExecutionPriority,
  lowLatencyAppliesTo,
} from "../lib/workflow/execution-priority";
import type { StartFallbackReason } from "../lib/workflow/start-type";
import type { WarmAssignResult } from "./warm-pool";
import type { WarmAssignment } from "./warm-pool-protocol";

export { buildRunAssignment as buildWarmAssignment } from "./warm-pool-protocol";

/**
 * Routing for the low-latency start: whether a run may try the warm pool, and
 * handing it over. Kept free of the executor's process state so every rule is
 * unit-tested (low-latency.test.ts); index.ts supplies the pool, the plan
 * lookup and the metrics.
 */

export type ClaimOutcome = WarmAssignResult | "not_entitled";

/** A run cleared to try the warm pool, and the labels its claim reports. */
export type LowLatencyStart = {
  organizationId: string;
  /** The message trigger type, for metrics. */
  triggerType: string;
};

/** The standard start, and why Low latency was not used (null: it does not apply). */
export type StandardStart = { standard: StartFallbackReason | null };

/**
 * Why a run got a standard start: the warm pool's answer when it was asked
 * (`warmResult`), else what the routing decided.
 */
export function standardStartReason(
  start: LowLatencyStart | StandardStart,
  warmResult: Exclude<WarmAssignResult, "claimed"> | undefined
): StartFallbackReason | null {
  switch (warmResult) {
    case undefined:
      return "standard" in start ? start.standard : "unavailable";
    case "miss":
      return "none_free";
    case "org_limited":
      return "org_limited";
    default:
      return "other";
  }
}

/**
 * A run may try the warm pool only when all of these hold; anything else is
 * the standard start, and none of them can block or fail the run:
 *  - it would otherwise get its own Job (k8s-job target) and a pool is running
 *  - it came from its workflow's own trigger, and that trigger type offers
 *    the setting (lowLatencyAppliesTo): never a manual or API run, so
 *    repeated manual runs cannot drain the pool
 *  - the workflow asks for a low-latency start
 *  - its organization's plan includes it; a failed check counts as "no"
 */
export async function resolveLowLatencyStart(params: {
  nodes: readonly unknown[];
  organizationId: string | null | undefined;
  target: string;
  triggerType: string;
  poolEnabled: boolean;
  isEntitled: (organizationId: string) => Promise<boolean>;
  recordClaim: (result: ClaimOutcome, triggerType: string) => void;
  onEntitlementError: (error: unknown) => void;
}): Promise<LowLatencyStart | StandardStart> {
  const { organizationId, triggerType } = params;
  if (
    params.target !== "k8s-job" ||
    !organizationId ||
    !lowLatencyAppliesTo(params.nodes, triggerType)
  ) {
    return { standard: null };
  }
  if (getWorkflowExecutionPriority(params.nodes) !== "low-latency") {
    return { standard: params.poolEnabled ? "not_requested" : null };
  }
  if (!params.poolEnabled) {
    return { standard: "unavailable" };
  }

  let entitled: boolean;
  try {
    entitled = await params.isEntitled(organizationId);
  } catch (error) {
    params.onEntitlementError(error);
    return { standard: "other" };
  }
  if (!entitled) {
    params.recordClaim("not_entitled", triggerType);
    return { standard: "not_entitled" };
  }
  return { organizationId, triggerType };
}

/**
 * Try to hand the run to a warm pod. Resolves to undefined when the run was
 * not cleared for it; otherwise the pool's answer, already counted. Anything
 * but "claimed" means the caller creates a per-run Job.
 */
export async function tryWarmStart(params: {
  pool:
    | {
        tryAssign(a: WarmAssignment, org: string): Promise<WarmAssignResult>;
      }
    | undefined;
  start: LowLatencyStart | undefined;
  assignment: WarmAssignment;
  recordClaim: (result: ClaimOutcome, triggerType: string) => void;
}): Promise<WarmAssignResult | undefined> {
  const { pool, start } = params;
  if (!(pool && start)) {
    return undefined;
  }
  const result = await pool.tryAssign(params.assignment, start.organizationId);
  params.recordClaim(result, start.triggerType);
  return result;
}
