// What the editor's bundle box says about its tips; safe in the browser.
import { isUnset } from "@/lib/web3/bundles/settings";
import { MAX_FEE_GWEI, resolveFeeOverrides } from "@/lib/web3/gas-defaults";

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

const TRAILING_ZEROS_RE = /\.?0+$/;

function gwei(value: number): string {
  if (value >= 1) {
    return String(Number(value.toFixed(2)));
  }
  // Never "1e-9": a fee has at most 9 decimals.
  return Number(value.toPrecision(3)).toFixed(9).replace(TRAILING_ZEROS_RE, "");
}

const TEMPLATE_MARK = "{{";
const FEE_FORMAT = `Use a number above 0 and up to ${MAX_FEE_GWEI} gwei, such as 1.5, with at most 9 decimals.`;

/** What to correct when the step would refuse the two fees, by field. A template is left to the run. */
export function bundleFeeErrors(
  priorityFeeGwei: unknown,
  maxFeeGwei: unknown
): { priorityFee?: string; maxFee?: string } {
  const literal = (value: unknown): unknown =>
    typeof value === "string" && value.includes(TEMPLATE_MARK)
      ? undefined
      : value;
  const first = resolveFeeOverrides(literal(priorityFeeGwei), undefined);
  const cap = resolveFeeOverrides(undefined, literal(maxFeeGwei));
  if ("error" in first || "error" in cap) {
    return {
      ...("error" in first && { priorityFee: FEE_FORMAT }),
      ...("error" in cap && { maxFee: FEE_FORMAT }),
    };
  }
  const both = resolveFeeOverrides(
    literal(priorityFeeGwei),
    literal(maxFeeGwei)
  );
  return "error" in both
    ? { maxFee: "Max Fee is below Priority Fee, so the step would fail." }
    : {};
}

// Only for fees the step takes (see bundleFeeErrors).
// Display only: the step computes tips in wei, rounded up, so the last digit can differ.
export function bundleTipsText(input: {
  blocks: number;
  increasePercent: number;
  priorityFeeGwei: unknown;
  maxFeeGwei: unknown;
  // The network's tip limit; undefined while the network is not known.
  tipLimitGwei?: number;
  /** Bundle and public: a copy is public from the first block on. */
  publicCopy?: boolean;
}): string {
  // Max Fee holds the whole price, so the network fee can leave less for the tip.
  const capNote = isUnset(input.maxFeeGwei)
    ? ""
    : " Max Fee also covers the network fee, so the tip paid can be lower.";
  if (input.blocks === 1) {
    return `Only one block, so there is no later offer to raise.${capNote}`;
  }
  if (input.increasePercent === 0) {
    return `Every block gets the same offer.${capNote}`;
  }
  const endNote = `${capNote}${input.publicCopy ? " The public copy keeps the first tip." : ""}`;
  const first = plainNumber(input.priorityFeeGwei);
  const limit = input.tipLimitGwei;
  const cap = plainNumber(input.maxFeeGwei);
  const limitName =
    limit === undefined
      ? "the network's tip limit"
      : `the network's tip limit of ${gwei(limit)} gwei`;
  if (first === undefined) {
    const stop =
      cap !== undefined && cap <= (limit ?? cap)
        ? `your Max Fee of ${gwei(cap)} gwei`
        : limitName;
    return `Each later block offers ${input.increasePercent}% more, up to ${stop}.${endNote}`;
  }
  // As the step plans them: later tips stop at the tip limit (never below the first), then the cap.
  const tipCeiling =
    limit === undefined ? Number.POSITIVE_INFINITY : Math.max(limit, first);
  const feeCeiling = cap ?? MAX_FEE_GWEI;
  const planned: number[] = [];
  for (let k = 0; k < input.blocks; k += 1) {
    planned.push(first * (1 + input.increasePercent / 100) ** k);
  }
  const text = `${planned
    .map((tip) => gwei(Math.min(tip, tipCeiling, feeCeiling)))
    .join(", then ")} gwei.`;
  const highest = planned.at(-1) ?? first;
  let stopNote = "";
  if (highest > Math.min(tipCeiling, feeCeiling)) {
    if (feeCeiling <= tipCeiling) {
      stopNote =
        cap === undefined
          ? " That is the highest fee a step can use."
          : " Max Fee stops it there.";
    } else {
      stopNote =
        first > (limit ?? first)
          ? ` It does not rise, because Priority Fee is above ${limitName}.`
          : ` It stops at ${limitName}.`;
    }
  }
  return `${text}${stopNote}${endNote}`;
}
