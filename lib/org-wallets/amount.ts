import { formatUnits } from "ethers";

const WHOLE_DECIMALS = 4;
const SMALL_DIGITS = 4;
const TRAILING_ZEROS = /\.?0+$/;

/** Decimals to keep: 4 from 1 up, 4 significant digits below 1. */
function placesFor(raw: bigint, decimals: number): number {
  const unit = BigInt(10) ** BigInt(decimals);
  if (raw >= unit || raw === BigInt(0)) {
    return WHOLE_DECIMALS;
  }
  // Leading zeros after the point, then the significant digits.
  const leadingZeros = decimals - raw.toString().length;
  return leadingZeros + SMALL_DIGITS;
}

function formatAt(
  raw: bigint,
  decimals: number,
  places: number,
  up: boolean
): string {
  if (places >= decimals) {
    const exact = formatUnits(raw, decimals);
    return exact.includes(".") ? exact.replace(TRAILING_ZEROS, "") : exact;
  }
  const unit = BigInt(10) ** BigInt(decimals - places);
  let kept = raw / unit;
  if (up && raw % unit !== BigInt(0)) {
    kept += BigInt(1);
  }
  const shown = formatUnits(kept, places);
  return shown.includes(".") ? shown.replace(TRAILING_ZEROS, "") : shown;
}

/** What a wallet holds (cut down) beside what it needs (rounded up): when it
 * holds less, the two never read the same. */
export function readableShortfall(
  held: bigint,
  needed: bigint,
  decimals: number
): { held: string; needed: string } {
  // At the needed amount's precision; a dust balance reads as 0.
  const places = placesFor(needed, decimals);
  return {
    held: formatAt(held, decimals, places, false),
    needed: formatAt(needed, decimals, places, true),
  };
}
