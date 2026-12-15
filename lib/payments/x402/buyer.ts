/**
 * Buyer-side x402 v2 payment builder for the web3/paid-request workflow step.
 *
 * The step calls an HTTP endpoint; when the endpoint answers 402 with an x402
 * v2 payment challenge, the helpers here validate the quoted requirement and
 * build the payment payload from the CHECKED quote with @x402/evm's
 * ExactEvmScheme, the same construction the PAYG autopay path uses. A
 * supplied payload is never signed: the requirements handed to the scheme
 * are rebuilt from the checked fields and the rail, so the seller's `extra`
 * is ignored (the EIP-712 domain comes from the rail) and the seller's
 * `asset` is verified against the rail but never copied into the signature.
 * The payload's `accepted` field is the one deliberate exception: it echoes
 * the seller's checked accepts entry unchanged, because a compliant seller
 * matches it against its own requirements field by field (see
 * buildPaymentHeader).
 *
 * No Turnkey and no DB here: the signer is injected as a ClientEvmSigner
 * (the step core backs it with Turnkey), so the quote-validation, bounds
 * and payload logic stays unit-testable.
 */
import "server-only";

import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import type { ClientEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { ethers } from "ethers";
import { BASE_RAIL } from "@/lib/payments/rails";

/** Hard ceiling per payment: 100 USDC at the rail's asset decimals. */
export const MAX_PAYMENT_USDC_RAW = ethers.parseUnits(
  "100",
  BASE_RAIL.assetDecimals
);

/**
 * Longest validity window this step will sign for, in seconds. A quote
 * asking for more is refused outright (see checkRequirement): the window
 * is echoed back to the seller in `accepted`, so silently shortening it
 * would leave the seller unable to match the payment.
 */
const MAX_VALIDITY_SECONDS = 600;

const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const RAW_AMOUNT_RE = /^[0-9]+$/;
const USDC_AMOUNT_RE = new RegExp(
  `^\\d+(\\.\\d{1,${BASE_RAIL.assetDecimals}})?$`
);

/** A 402 requirement that survived every check in `checkQuote`. */
export type CheckedQuote = {
  /** Quoted amount in USDC raw units (the rail's asset decimals). */
  amountRaw: bigint;
  /** Seller's payee address, validated as a 0x address. */
  payTo: string;
  /**
   * Payment validity window in seconds: the seller's maxTimeoutSeconds,
   * floored. Quotes asking for more than MAX_VALIDITY_SECONDS are refused
   * in checkRequirement, so this is never a shortened version of what the
   * seller asked for.
   */
  validitySeconds: number;
  /**
   * The seller's accepts entry exactly as received. Carried through so
   * the payment payload can echo it as `accepted` unchanged; the fields
   * above are the checked reading of it, and the signature is built from
   * those and the rail, never from this object.
   */
  requirement: PaymentRequirements;
};

export type QuoteCheckFailure = {
  ok: false;
  /** Short machine-readable reason, safe to surface to the workflow author. */
  code:
    | "NOT_X402_V2"
    | "NO_ACCEPTABLE_REQUIREMENT"
    | "INVALID_MAX_PRICE"
    | "AMOUNT_EXCEEDS_MAX_PRICE"
    | "AMOUNT_EXCEEDS_CEILING"
    | "VALIDITY_EXCEEDS_MAX"
    | "PAYEE_MISMATCH";
  error: string;
};

export type QuoteCheckResult =
  | { ok: true; quote: CheckedQuote }
  | QuoteCheckFailure;

export type QuoteCheckOptions = {
  /**
   * The step's required max price in human USDC (e.g. "0.25"). A quote
   * above this is refused; a quote exactly at it is accepted. Must parse
   * to a positive amount at the rail's asset decimals.
   */
  maxPriceUsdc: string;
  /** Optional expected payee. When set, any other payTo is refused. */
  expectedPayTo?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHexAddress(value: unknown): value is string {
  return typeof value === "string" && HEX_ADDRESS_RE.test(value);
}

/**
 * Parse a human USDC amount ("0.25", "100") into raw units at the rail's
 * asset decimals. Returns null for anything that is not a finite, positive
 * decimal with at most that many fractional digits. Strict: no exponents,
 * no whitespace, no signs. The regex is the strict front door; ethers does
 * the decimal math so the decimals live only in the rail.
 */
export function parseUsdcToRaw(value: string): bigint | null {
  if (!USDC_AMOUNT_RE.test(value)) {
    return null;
  }
  try {
    const raw = ethers.parseUnits(value, BASE_RAIL.assetDecimals);
    return raw > BigInt(0) ? raw : null;
  } catch {
    return null;
  }
}

/** Format raw USDC units as a human amount, e.g. "0.25". Exported for step
 * outputs. */
export function formatUsdc(raw: bigint): string {
  return ethers.formatUnits(raw, BASE_RAIL.assetDecimals);
}

type RawRequirement = {
  scheme: unknown;
  network: unknown;
  amount: unknown;
  asset: unknown;
  payTo: unknown;
  maxTimeoutSeconds: unknown;
};

/**
 * The outcome of checking one `accepts` entry. "unsupported" covers every
 * refusal the author cannot act on (wrong scheme/network/asset, malformed
 * fields); "validity" is kept distinct because the entry is otherwise
 * payable and the author can ask the seller for a shorter window.
 */
type RequirementCheck =
  | {
      status: "ok";
      amountRaw: bigint;
      payTo: string;
      validitySeconds: number;
      requirement: PaymentRequirements;
    }
  | { status: "unsupported" }
  | { status: "validity"; validitySeconds: number };

/**
 * Check one 402 `accepts` entry against the only shape this step pays:
 * x402 v2 `exact` for USDC on the Base rail.
 */
function checkRequirement(entry: unknown): RequirementCheck {
  if (!isRecord(entry)) {
    return { status: "unsupported" };
  }
  const req = entry as RawRequirement;
  if (req.scheme !== "exact") {
    return { status: "unsupported" };
  }
  if (req.network !== BASE_RAIL.network) {
    return { status: "unsupported" };
  }
  // The asset must name the rail's USDC contract, but the value is only ever
  // USED for comparison: the signature's verifyingContract comes from the
  // rail, so a seller-supplied asset string cannot redirect the signature.
  if (
    typeof req.asset !== "string" ||
    req.asset.toLowerCase() !== BASE_RAIL.asset.toLowerCase()
  ) {
    return { status: "unsupported" };
  }
  if (typeof req.amount !== "string" || !RAW_AMOUNT_RE.test(req.amount)) {
    return { status: "unsupported" };
  }
  const amountRaw = BigInt(req.amount);
  if (amountRaw <= BigInt(0)) {
    return { status: "unsupported" };
  }
  if (!isHexAddress(req.payTo)) {
    return { status: "unsupported" };
  }
  const maxTimeoutSeconds = req.maxTimeoutSeconds;
  if (
    typeof maxTimeoutSeconds !== "number" ||
    !Number.isFinite(maxTimeoutSeconds) ||
    maxTimeoutSeconds <= 0
  ) {
    return { status: "unsupported" };
  }
  // A validity window over the cap is refused, not shortened: the entry
  // is echoed back as the payload's `accepted`, and the seller matches
  // that field by field, so a capped value would read as a different
  // requirement and the seller would answer 402 after the authorization
  // was sent.
  if (maxTimeoutSeconds > MAX_VALIDITY_SECONDS) {
    return {
      status: "validity",
      validitySeconds: Math.floor(maxTimeoutSeconds),
    };
  }
  return {
    status: "ok",
    amountRaw,
    payTo: req.payTo,
    validitySeconds: Math.floor(maxTimeoutSeconds),
    requirement: entry as PaymentRequirements,
  };
}

/**
 * Parse an x402 v2 402 response body and check the first acceptable payment
 * requirement against the step's bounds. x402 v1 challenges are out of scope
 * and refused here.
 */
export function checkQuote(
  body: unknown,
  options: QuoteCheckOptions
): QuoteCheckResult {
  if (!isRecord(body)) {
    return {
      ok: false,
      code: "NOT_X402_V2",
      error: "Not an x402 v2 payment challenge: expected a JSON object body",
    };
  }
  if (body.x402Version !== 2) {
    return {
      ok: false,
      code: "NOT_X402_V2",
      error:
        "Not an x402 v2 payment challenge: x402Version 2 required (v1 challenges are not supported)",
    };
  }
  const accepts = body.accepts;
  if (!Array.isArray(accepts) || accepts.length === 0) {
    return {
      ok: false,
      code: "NO_ACCEPTABLE_REQUIREMENT",
      error: "402 response carries no payment requirements",
    };
  }

  const maxPriceRaw = parseUsdcToRaw(options.maxPriceUsdc.trim());
  if (maxPriceRaw === null) {
    return {
      ok: false,
      code: "INVALID_MAX_PRICE",
      error: `Invalid max price "${options.maxPriceUsdc}": expected a positive USDC amount with at most ${BASE_RAIL.assetDecimals} decimals`,
    };
  }

  // Take the first acceptable entry that also passes the price checks: a
  // seller may offer several entries, and an over-priced first entry must
  // not refuse a later one the step would happily pay. When no entry
  // passes, the first price failure is the refusal worth surfacing; an
  // entry refused only for its validity window is tracked the same way,
  // so that refusal names the window rather than the supported shape.
  let candidate: Extract<RequirementCheck, { status: "ok" }> | null = null;
  let priceFailure: QuoteCheckFailure | null = null;
  let validityFailure: QuoteCheckFailure | null = null;
  for (const entry of accepts) {
    const checked = checkRequirement(entry);
    if (checked.status === "validity") {
      validityFailure ??= {
        ok: false,
        code: "VALIDITY_EXCEEDS_MAX",
        error: `Quoted validity window of ${checked.validitySeconds} seconds exceeds the ${MAX_VALIDITY_SECONDS} second maximum this step will sign for`,
      };
      continue;
    }
    if (checked.status !== "ok") {
      continue;
    }
    if (checked.amountRaw > maxPriceRaw) {
      priceFailure ??= {
        ok: false,
        code: "AMOUNT_EXCEEDS_MAX_PRICE",
        error: `Quoted ${formatUsdc(checked.amountRaw)} USDC exceeds the step max price of ${formatUsdc(maxPriceRaw)} USDC`,
      };
      continue;
    }
    if (checked.amountRaw >= MAX_PAYMENT_USDC_RAW) {
      priceFailure ??= {
        ok: false,
        code: "AMOUNT_EXCEEDS_CEILING",
        error: `Quoted ${formatUsdc(checked.amountRaw)} USDC is not under the 100 USDC per-payment ceiling`,
      };
      continue;
    }
    candidate = checked;
    break;
  }
  if (!candidate) {
    if (priceFailure) {
      return priceFailure;
    }
    if (validityFailure) {
      return validityFailure;
    }
    return {
      ok: false,
      code: "NO_ACCEPTABLE_REQUIREMENT",
      error:
        "No acceptable payment requirement: only x402 v2 'exact' for USDC on Base (eip155:8453) is supported",
    };
  }

  const expectedPayTo = options.expectedPayTo?.trim();
  if (expectedPayTo) {
    if (!isHexAddress(expectedPayTo)) {
      return {
        ok: false,
        code: "PAYEE_MISMATCH",
        error: `Invalid expected payee "${expectedPayTo}": not a 0x address`,
      };
    }
    if (candidate.payTo.toLowerCase() !== expectedPayTo.toLowerCase()) {
      return {
        ok: false,
        code: "PAYEE_MISMATCH",
        error: `Quoted payee ${candidate.payTo} does not match the expected payee ${expectedPayTo}`,
      };
    }
  }

  return { ok: true, quote: candidate };
}

/** The EIP-3009 authorization fields inside the payment payload. */
export type PaymentAuthorization = {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
};

/**
 * Rebuild the x402 payment requirements from the CHECKED quote and the
 * rail. Nothing is copied from the seller's `accepts` entry beyond the
 * fields checkQuote validated: the asset and the EIP-712 domain in `extra`
 * come from the rail, so a seller-supplied asset or domain can never reach
 * the signature.
 */
export function buildPaymentRequirements(
  quote: CheckedQuote
): PaymentRequirements {
  return {
    scheme: "exact",
    network: BASE_RAIL.network,
    amount: quote.amountRaw.toString(),
    asset: BASE_RAIL.asset,
    payTo: quote.payTo,
    maxTimeoutSeconds: quote.validitySeconds,
    extra: { name: BASE_RAIL.domain.name, version: BASE_RAIL.domain.version },
  } as PaymentRequirements;
}

/**
 * Build the PAYMENT-SIGNATURE header value for a checked quote: the exact
 * scheme signs the EIP-3009 authorization, and the partial payload it
 * returns is wrapped with the resource and the accepted requirements,
 * exactly as the x402 client assembles it (and as the PAYG autopay path
 * wraps it for the facilitator). A v2 payload without `accepted` matches
 * no requirement on a compliant seller, which would answer 402 again
 * after the signed authorization had already been sent.
 *
 * `accepted` is the seller's checked accepts entry UNCHANGED, not the
 * rail-rebuilt requirements the signature is built from: the seller's
 * findMatchingRequirements compares it against its own requirements
 * field by field (deep equality on scheme, network, amount, asset,
 * payTo and maxTimeoutSeconds), so any normalisation on our side (a
 * checksummed asset where the seller sent lowercase, a shortened
 * validity window) reads as a different requirement and the match
 * fails. Echoing is safe because checkQuote has already verified every
 * field of the entry, and nothing in it reaches the signature: the
 * signed authorization is built from the checked fields and the rail.
 *
 * Returns the header and the signed authorization, whose nonce and fields
 * the caller reports once the payment has been sent.
 */
export async function buildPaymentHeader(params: {
  quote: CheckedQuote;
  resourceUrl: string;
  signer: ClientEvmSigner;
}): Promise<{ header: string; authorization: PaymentAuthorization }> {
  const requirements = buildPaymentRequirements(params.quote);
  const partial = (await new ExactEvmScheme(params.signer).createPaymentPayload(
    2,
    requirements
  )) as unknown as {
    x402Version: number;
    payload: Record<string, unknown>;
  };
  const payload = {
    x402Version: partial.x402Version,
    resource: { url: params.resourceUrl },
    accepted: params.quote.requirement,
    payload: partial.payload,
  } as unknown as PaymentPayload;
  const authorization = partial.payload.authorization as PaymentAuthorization;
  return { header: encodePaymentSignatureHeader(payload), authorization };
}

/**
 * Decode an x402 v2 PAYMENT-REQUIRED response header (standard base64 JSON).
 * Returns null when the header is absent or unusable.
 */
export function decodePaymentRequiredHeader(
  header: string | null
): unknown | null {
  if (!header) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(header, "base64").toString("utf-8"));
  } catch {
    return null;
  }
}
