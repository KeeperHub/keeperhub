import type { Capability } from "../capabilities";
import type { PolicyCheckpoint } from "../constants";
import type { ReservationHandle } from "../limits";
import type { GrantSubject } from "../store";
import type { PolicyDecision, PolicyFacts, Principal } from "../types";

export type GuardInput = {
  principal: Principal;
  organizationId: string | null | undefined;
  capability: Capability;
  facts: PolicyFacts;
  checkpoint: PolicyCheckpoint;
  /**
   * When set, the grant layer is consulted: the subject must hold a grant
   * covering this resource or the action was never reachable. Control-plane
   * checks that are not resource-scoped leave it unset.
   */
  grantSubject?: GrantSubject;
  executionId?: string;
  nodeId?: string;
  workflowId?: string;
};

export type GuardVerdict = {
  blocked: boolean;
  decision: PolicyDecision;
  /**
   * Budget taken for this action, to be settled when it succeeds and released
   * when it fails. Empty when nothing was charged.
   */
  reservations?: readonly ReservationHandle[];
};
