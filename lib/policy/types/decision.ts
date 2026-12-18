import type { Capability } from "../capabilities";
import type {
  PolicyCheckpoint,
  PolicyDecisionReason,
  PolicyEffect,
  PolicyLimitMetric,
  PolicyOutcome,
} from "../constants";
import type { PolicyFacts, PolicySignalBundle } from "./facts";
import type { Principal } from "./principal";

export type PolicyRequest = {
  principal: Principal;
  organizationId: string;
  capability: Capability;
  facts: PolicyFacts;
  signals?: PolicySignalBundle;
  checkpoint: PolicyCheckpoint;
  /** Correlation identifiers, carried into the decision log. */
  executionId?: string;
  nodeId?: string;
  workflowId?: string;
};

export type MatchedStatement = {
  policyId: string;
  sid: string;
  effect: PolicyEffect;
};

/**
 * A reservation held against a limit. Settled when the action succeeds,
 * released when it fails, so concurrent actions cannot both squeeze under a cap.
 */
export type PolicyReservation = {
  reservationId: string;
  policyId: string;
  sid: string;
  metric: PolicyLimitMetric;
  amount: string;
};

export type PolicyDecision = {
  outcome: PolicyOutcome;
  reason: PolicyDecisionReason;
  /** Empty when unmanaged. */
  matched: readonly MatchedStatement[];
  /** Policies whose `manages` scope claimed this request. */
  governingPolicyIds: readonly string[];
  reservations: readonly PolicyReservation[];
  /** Content-addressed over the effective action; links the node and signing checks. */
  receiptId?: string;
  /** User-facing explanation. Redacted, never leaks policy internals. */
  message?: string;
  policyVersion: string | null;
  /** True when a governing policy is in monitor mode, so nothing was blocked. */
  observedOnly: boolean;
  evaluatedAt: number;
  durationMs: number;
};

/** Non-blocking evaluation result used by advisory checkpoints. */
export type PolicyEvaluation = {
  decision: PolicyDecision;
  wouldBlock: boolean;
};

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/** What a guard returns when it permits an action to proceed. */
export type PolicyGuardAllowed = {
  blocked: false;
  decision: PolicyDecision;
};

export type PolicyGuardBlocked = {
  blocked: true;
  decision: PolicyDecision;
};

export type PolicyGuardResult = PolicyGuardAllowed | PolicyGuardBlocked;
