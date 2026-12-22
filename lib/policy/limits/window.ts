import type { PolicyLimitWindow } from "../constants";

const WINDOW_MS: Record<PolicyLimitWindow, number> = {
  "1h": 3_600_000,
  "1d": 86_400_000,
  "7d": 604_800_000,
  "30d": 2_592_000_000,
};

/**
 * The start of the window a moment falls in.
 *
 * Fixed windows rather than rolling ones, so the counter is a row that can be
 * incremented atomically. A rolling window would need every past action summed
 * on each decision, which is both slower and racy.
 */
export function windowStart(window: PolicyLimitWindow, now: Date): Date {
  const size = WINDOW_MS[window];
  return new Date(Math.floor(now.getTime() / size) * size);
}
