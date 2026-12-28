/** How far an open request is. */
export type DeletionState = {
  deleteAfter: string;
  /** Its last minutes: the organization is stopped for it. */
  isRunning: boolean;
  /** Set when the time is over and a try has failed. */
  triesUntil: string | null;
};

/** What every member is told on top of the app; shared by server and banner. */
export type OrganizationNotice = {
  deletion:
    | (DeletionState & { requesterName: string; canCancel: boolean })
    | null;
  /** The circuit breaker is on, and not because of the delete. */
  stopped: boolean;
  canReset: boolean;
};

/**
 * What the link in an email is about. newer: another request is open now.
 * over: given up, or ended without a delete.
 */
export type DeletionLinkState =
  | "open"
  | "cancelled"
  | "deleted"
  | "restored"
  | "newer"
  | "over";
