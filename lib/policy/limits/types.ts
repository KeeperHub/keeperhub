import type { PolicyLimit } from "../types";

export type ReservationHandle = {
  reservationId: string;
  sid: string;
};

export type ReserveOutcome =
  | { ok: true; reservations: ReservationHandle[] }
  | { ok: false; sid: string };

export type LimitEntry = {
  policyId: string;
  sid: string;
  limit: PolicyLimit;
};
