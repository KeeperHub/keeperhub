// What the editor's bundle box says about its tips; safe in the browser.
import { MAX_FEE_GWEI } from "@/lib/web3/gas-defaults";

const DECIMAL_RE = /^\d+(\.\d+)?$/;

/** A plain decimal number, not a template or empty text. */
function plainNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return typeof value === "string" && DECIMAL_RE.test(value.trim())
    ? Number(value.trim())
    : undefined;
}

function gwei(value: number): string {
  return String(Number(value.toFixed(2)));
}

// Display only: the step computes tips in wei, rounded up, so the last digit can differ.
export function bundleTipsText(input: {
  blocks: number;
  increasePercent: number;
  priorityFeeGwei: unknown;
  maxFeeGwei: unknown;
  // The network's tip limit; undefined while the network is not known.
  tipLimitGwei?: number;
}): string {
  if (input.increasePercent === 0 || input.blocks === 1) {
    return input.blocks === 1
      ? "Only one block, so there is no later offer to raise."
      : "Every block gets the same offer.";
  }
  const first = plainNumber(input.priorityFeeGwei);
  const limit = input.tipLimitGwei;
  const cap = plainNumber(input.maxFeeGwei);
  const limitNote =
    limit === undefined
      ? "the network's tip limit"
      : `the network's tip limit of ${gwei(limit)} gwei`;
  if (first === undefined || first <= 0) {
    return `Each later block offers ${input.increasePercent}% more, up to ${limitNote}.`;
  }
  // As the step plans them: later tips stop at the tip limit (never below the first), then the cap.
  const tipCeiling =
    limit === undefined ? Number.POSITIVE_INFINITY : Math.max(limit, first);
  const feeCeiling = cap ?? MAX_FEE_GWEI;
  const planned: number[] = [];
  for (let k = 0; k < input.blocks; k += 1) {
    planned.push(first * (1 + input.increasePercent / 100) ** k);
  }
  const tips = planned.map((tip) =>
    gwei(Math.min(tip, tipCeiling, feeCeiling))
  );
  const text = `${tips.join(", then ")} gwei.`;
  const highest = planned.at(-1) ?? first;
  if (highest <= Math.min(tipCeiling, feeCeiling)) {
    return text;
  }
  if (feeCeiling <= tipCeiling) {
    return `${text} ${cap === undefined ? "That is the highest fee a step can use." : "Max Fee stops it there."}`;
  }
  return first > (limit ?? first)
    ? `${text} It does not rise, because Priority Fee is above ${limitNote}.`
    : `${text} It stops at ${limitNote}.`;
}
