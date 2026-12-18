/**
 * How long a compiled policy set may be served from cache, and how long a
 * last-known-good set may be served after the store starts failing. Past the
 * stale window the engine denies with STORE_UNAVAILABLE rather than guessing.
 */
export const POLICY_CACHE_TTL_MS =
  process.env.CI || process.env.NODE_ENV === "test" ? 0 : 30_000;

export const POLICY_STALE_SERVE_MAX_MS = 300_000;

/**
 * How long a decision receipt stays consumable by the signing-time check.
 * Matches the stale-inflight window used by the value ledger so a crashed pod
 * cannot leave a reusable receipt behind.
 */
export const POLICY_RECEIPT_TTL_MS = 900_000;

/** Current policy document schema version. */
/**
 * The name a policy carries until it is given one.
 *
 * "Draft" rather than "Untitled" because it says something true about the
 * policy's state: a new policy starts in monitor mode, recording what it would
 * have done without blocking anything, and stays a draft until enforcement is
 * turned on.
 */
export const DEFAULT_POLICY_NAME = "Draft policy" as const;

export const POLICY_SCHEMA_VERSION = "2026-08" as const;
