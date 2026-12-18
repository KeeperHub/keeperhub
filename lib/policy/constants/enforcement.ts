/**
 * Whether a policy blocks or only observes. Monitor mode evaluates and records
 * exactly as enforce mode does, and never changes the outcome of a request.
 */
export const PolicyEnforcementMode = {
  MONITOR: "monitor",
  ENFORCE: "enforce",
} as const;

export type PolicyEnforcementMode =
  (typeof PolicyEnforcementMode)[keyof typeof PolicyEnforcementMode];

/** Where in the request lifecycle a decision was made. */
export const PolicyCheckpoint = {
  /** Authoring time. Advisory only, never blocks a run. */
  AUTHORING: "authoring",
  /** At the node, after its values resolve. The authoritative decision. */
  NODE: "node",
  /** Before bytes are signed. Backstop for paths that skip the node check. */
  SIGNING: "signing",
  /** A mutating API call. The control-plane checkpoint. */
  CONTROL_PLANE: "control_plane",
} as const;

export type PolicyCheckpoint =
  (typeof PolicyCheckpoint)[keyof typeof PolicyCheckpoint];

/** Lifecycle of a reserved budget amount. Mirrors the org value ledger. */
export const PolicyReservationStatus = {
  RESERVED: "reserved",
  SETTLED: "settled",
  RELEASED: "released",
} as const;

export type PolicyReservationStatus =
  (typeof PolicyReservationStatus)[keyof typeof PolicyReservationStatus];
