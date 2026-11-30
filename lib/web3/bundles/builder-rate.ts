// A per-builder send budget for this process, so bursts of bundle steps do not
// get the platform throttled by a builder. Requests past it wait a little, then go unsent.

export const DEFAULT_BUILDER_RPS = 20;
// Up to this long a request waits for its turn; past it the builder is skipped.
export const BUILDER_TURN_WAIT_MS = 1000;
const BUILDERS_KEPT = 500;

/** BUNDLE_BUILDER_RPS: requests per second to one builder from this process (default 20). */
export function builderRps(
  raw: string | undefined = process.env.BUNDLE_BUILDER_RPS
): number {
  const value = Number(raw?.trim() || Number.NaN);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_BUILDER_RPS;
}

// The time each builder's next request is due (GCRA), keyed by endpoint URL.
const due = new Map<string, number>();

/**
 * Takes one request turn for a builder: up to `rps` at once, then one every
 * 1/rps seconds. Resolves true when the request may go (after any wait), false
 * when its turn is more than `maxWaitMs` away (nothing is reserved then).
 */
export async function takeBuilderTurn(
  key: string,
  options: {
    rps?: number;
    maxWaitMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<boolean> {
  const rps = options.rps ?? builderRps();
  const maxWaitMs = options.maxWaitMs ?? BUILDER_TURN_WAIT_MS;
  const now = (options.now ?? Date.now)();
  const interval = 1000 / rps;
  const next = Math.max(due.get(key) ?? now, now);
  // A full second's burst is allowed before requests are spaced.
  const wait = next - now - Math.max(0, 1000 - interval);
  if (wait > maxWaitMs) {
    return false;
  }
  if (!due.has(key) && due.size >= BUILDERS_KEPT) {
    due.clear();
  }
  due.set(key, next + interval);
  if (wait > 0) {
    await (
      options.sleep ??
      ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
    )(wait);
  }
  return true;
}

/** For tests: forget every builder's budget. */
export function resetBuilderTurns(): void {
  due.clear();
}
