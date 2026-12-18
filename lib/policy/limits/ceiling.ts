/**
 * Take headroom out of a limit, or report that there is none.
 *
 * The increment is conditional and atomic: the update only applies when the new
 * total still fits, so two actions racing for the last of a budget cannot both
 * read the same headroom and both proceed. Checking first and writing second
 * would let both through and discover the overspend afterwards.
 */
/**
 * Whether `amount` is already past `max`, compared exactly.
 *
 * Both arrive as decimal strings and either can be a token amount far beyond
 * what a float holds, so the comparison is done on scaled integers. A parse
 * failure answers true: a ceiling whose operands cannot be read is not a
 * ceiling that has room.
 */
export function exceedsCeiling(amount: string, max: string): boolean {
  const scaled = (value: string): bigint | null => {
    // Coerced, so a caller that hands over a number answers "no room" through
    // the documented parse failure rather than throwing out of the comparison.
    const trimmed = String(value).trim();
    if (!DECIMAL_RE.test(trimmed)) {
      return null;
    }
    const [whole, fraction = ""] = trimmed.split(".");
    return BigInt(whole + fraction.padEnd(SCALE, "0").slice(0, SCALE));
  };
  const left = scaled(amount);
  const right = scaled(max);
  if (left === null || right === null) {
    return true;
  }
  return left > right;
}

/** Fractional digits kept when comparing a decimal ceiling. */
const SCALE = 18;
const DECIMAL_RE = /^\d+(\.\d+)?$/;
