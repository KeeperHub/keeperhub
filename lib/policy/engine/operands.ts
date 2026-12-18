/**
 * The values a fact offers a comparison.
 *
 * A list-backed fact (the assets a call moves, its counterparties, a workflow's
 * tags) resolves to several strings, and they are alternatives rather than a
 * tuple: one asset contributes both its address and its symbol. So a comparison
 * holds when any one of them holds, and a negated comparison holds only when
 * none of them do. Comparing the list itself would stringify it to a
 * comma-joined value that matches nothing, which silently turns an asset or
 * counterparty deny into a no-op.
 */
export function comparableValues(left: unknown): unknown[] {
  return Array.isArray(left) ? left : [left];
}
