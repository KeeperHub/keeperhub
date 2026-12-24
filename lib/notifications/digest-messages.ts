// Shared user-facing copy for the execution digest, used by both the client
// settings UI and the server settings API so the two never drift.

export const DIGEST_REQUIRES_SUBSCRIBER_ERROR =
  "Add at least one subscriber to enable the digest.";

export const DIGEST_REQUIRES_CADENCE_ERROR =
  "Choose at least one frequency to enable the digest.";

/** Why nobody chosen gets the digest; completes "cannot receive it: ...". */
export const DIGEST_UNREACHABLE_REASON =
  "they are no longer an owner or admin, their account is deactivated, or they have no verified email";
