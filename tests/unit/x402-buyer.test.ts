import { decodePaymentSignatureHeader } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import type { PaymentRequirements } from "@x402/core/types";
import type { ClientEvmSigner } from "@x402/evm";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { BASE_RAIL } from "@/lib/payments/rails";
import {
  buildPaymentHeader,
  buildPaymentRequirements,
  type CheckedQuote,
  checkQuote,
  decodePaymentRequiredHeader,
  MAX_PAYMENT_USDC_RAW,
  parseUsdcToRaw,
} from "@/lib/payments/x402/buyer";

const PAYEE = "0x1111111111111111111111111111111111111111";
const OTHER_PAYEE = "0x2222222222222222222222222222222222222222";
const USDC = BASE_RAIL.asset;

function v2Body(accepts: unknown[], x402Version = 2): unknown {
  return { x402Version, accepts };
}

function exactRequirement(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    scheme: "exact",
    network: "eip155:8453",
    amount: "10000",
    asset: USDC,
    payTo: PAYEE,
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2" },
    ...overrides,
  };
}

describe("parseUsdcToRaw", () => {
  it("parses human USDC amounts to 6-decimal raw units", () => {
    expect(parseUsdcToRaw("0.25")).toBe(BigInt(250_000));
    expect(parseUsdcToRaw("1")).toBe(BigInt(1_000_000));
    expect(parseUsdcToRaw("100")).toBe(BigInt(100_000_000));
    expect(parseUsdcToRaw("0.000001")).toBe(BigInt(1));
  });

  it("rejects non-positive, malformed, and over-precise amounts", () => {
    for (const bad of [
      "",
      "abc",
      "-1",
      "0",
      "0.00",
      "0.0000001",
      "1e5",
      " 1",
      "1 ",
      "+1",
      ".5",
      "1.2345678",
    ]) {
      expect(parseUsdcToRaw(bad), bad).toBeNull();
    }
  });
});

describe("checkQuote", () => {
  const opts = { maxPriceUsdc: "1" };

  it("accepts a valid v2 exact/USDC/Base quote under the max price", () => {
    const result = checkQuote(v2Body([exactRequirement()]), opts);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.quote.amountRaw).toBe(BigInt(10_000));
      expect(result.quote.payTo).toBe(PAYEE);
      expect(result.quote.validitySeconds).toBe(300);
    }
  });

  it("refuses non-v2 challenges", () => {
    for (const body of [
      v2Body([exactRequirement()], 1),
      { accepts: [exactRequirement()] },
      "not an object",
      null,
    ]) {
      const result = checkQuote(body, opts);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("NOT_X402_V2");
      }
    }
  });

  it("refuses an empty accepts list", () => {
    const result = checkQuote(v2Body([]), opts);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("NO_ACCEPTABLE_REQUIREMENT");
    }
  });

  it("refuses wrong scheme, network, or asset", () => {
    const bad = [
      exactRequirement({ scheme: "upto" }),
      exactRequirement({ scheme: "exact", network: "eip155:1" }),
      exactRequirement({ asset: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" }),
      exactRequirement({ asset: "not-an-address" }),
    ];
    for (const entry of bad) {
      const result = checkQuote(v2Body([entry]), opts);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("NO_ACCEPTABLE_REQUIREMENT");
      }
    }
  });

  it("accepts the asset case-insensitively", () => {
    const result = checkQuote(
      v2Body([exactRequirement({ asset: USDC.toLowerCase() })]),
      opts
    );
    expect(result.ok).toBe(true);
  });

  it("refuses malformed amount, payee, and validity fields", () => {
    const bad = [
      exactRequirement({ amount: "0" }),
      exactRequirement({ amount: "-5" }),
      exactRequirement({ amount: "10.5" }),
      exactRequirement({ amount: 10_000 }),
      exactRequirement({ payTo: "not-an-address" }),
      exactRequirement({ payTo: "0x1234" }),
      exactRequirement({ maxTimeoutSeconds: 0 }),
      exactRequirement({ maxTimeoutSeconds: -10 }),
      exactRequirement({ maxTimeoutSeconds: "300" }),
      {},
    ];
    for (const entry of bad) {
      const result = checkQuote(v2Body([entry]), opts);
      expect(result.ok).toBe(false);
    }
  });

  it("accepts a quote exactly at the step max price", () => {
    // 1 USDC == max price of "1": at the max is payable, only above is not.
    const atMax = checkQuote(
      v2Body([exactRequirement({ amount: "1000000" })]),
      opts
    );
    expect(atMax.ok).toBe(true);
    if (atMax.ok) {
      expect(atMax.quote.amountRaw).toBe(BigInt(1_000_000));
    }
  });

  it("refuses a quote above the step max price", () => {
    const above = checkQuote(
      v2Body([exactRequirement({ amount: "1000001" })]),
      opts
    );
    expect(above.ok).toBe(false);
    if (!above.ok) {
      expect(above.code).toBe("AMOUNT_EXCEEDS_MAX_PRICE");
    }
  });

  it("takes the first entry that passes the price check", () => {
    // The first Base USDC entry is over the max price and the second is
    // under it: the second is the quote to pay, not a refusal.
    const result = checkQuote(
      v2Body([
        exactRequirement({ amount: "2000000" }),
        exactRequirement({ amount: "5000", payTo: OTHER_PAYEE }),
      ]),
      opts
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.quote.amountRaw).toBe(BigInt(5000));
      expect(result.quote.payTo).toBe(OTHER_PAYEE);
    }

    // Every acceptable entry over the max price: the refusal names the
    // price, not a missing requirement.
    const allOver = checkQuote(
      v2Body([
        exactRequirement({ amount: "2000000" }),
        exactRequirement({ amount: "3000000" }),
      ]),
      opts
    );
    expect(allOver.ok).toBe(false);
    if (!allOver.ok) {
      expect(allOver.code).toBe("AMOUNT_EXCEEDS_MAX_PRICE");
    }
  });

  it("refuses a quote at or above the 100 USDC ceiling", () => {
    expect(MAX_PAYMENT_USDC_RAW).toBe(BigInt(100_000_000));
    const atCeiling = checkQuote(
      v2Body([exactRequirement({ amount: "100000000" })]),
      { maxPriceUsdc: "1000" }
    );
    expect(atCeiling.ok).toBe(false);
    if (!atCeiling.ok) {
      expect(atCeiling.code).toBe("AMOUNT_EXCEEDS_CEILING");
    }
  });

  it("refuses an invalid step max price without signing", () => {
    const result = checkQuote(v2Body([exactRequirement()]), {
      maxPriceUsdc: "bogus",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INVALID_MAX_PRICE");
    }
  });

  it("enforces the optional expected payee", () => {
    const mismatch = checkQuote(v2Body([exactRequirement()]), {
      maxPriceUsdc: "1",
      expectedPayTo: OTHER_PAYEE,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.code).toBe("PAYEE_MISMATCH");
    }

    // Case-insensitive match is accepted.
    const match = checkQuote(v2Body([exactRequirement()]), {
      maxPriceUsdc: "1",
      expectedPayTo: PAYEE.toLowerCase(),
    });
    expect(match.ok).toBe(true);

    // No expected payee: any payee is accepted.
    const unset = checkQuote(
      v2Body([exactRequirement({ payTo: OTHER_PAYEE })]),
      opts
    );
    expect(unset.ok).toBe(true);
  });

  it("refuses a validity window over 10 minutes and floors fractional seconds", () => {
    // A window over the cap is refused, not shortened: the entry is
    // echoed back as the payload's `accepted` and the seller matches it
    // field by field, so a capped value would read as a different
    // requirement and the payment would be answered with another 402.
    const overCap = checkQuote(
      v2Body([exactRequirement({ maxTimeoutSeconds: 3600 })]),
      opts
    );
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) {
      // The refusal names the window, not the supported shape: the entry
      // was otherwise payable.
      expect(overCap.code).toBe("VALIDITY_EXCEEDS_MAX");
      expect(overCap.error).toContain("3600");
      expect(overCap.error).toContain("600");
    }
    const atCap = checkQuote(
      v2Body([exactRequirement({ maxTimeoutSeconds: 600 })]),
      opts
    );
    expect(atCap.ok).toBe(true);
    if (atCap.ok) {
      expect(atCap.quote.validitySeconds).toBe(600);
    }
    const floored = checkQuote(
      v2Body([exactRequirement({ maxTimeoutSeconds: 61.9 })]),
      opts
    );
    expect(floored.ok).toBe(true);
    if (floored.ok) {
      expect(floored.quote.validitySeconds).toBe(61);
    }
  });

  it("picks the first acceptable requirement, skipping unacceptable ones", () => {
    const result = checkQuote(
      v2Body([
        exactRequirement({ scheme: "upto" }),
        exactRequirement({ network: "eip155:1" }),
        exactRequirement({ amount: "5000", payTo: OTHER_PAYEE }),
      ]),
      opts
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.quote.amountRaw).toBe(BigInt(5000));
      expect(result.quote.payTo).toBe(OTHER_PAYEE);
    }
  });
});

describe("buildPaymentHeader", () => {
  const quote: CheckedQuote = {
    amountRaw: BigInt(10_000),
    payTo: PAYEE,
    validitySeconds: 300,
    requirement: exactRequirement() as unknown as PaymentRequirements,
  };
  const FROM = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const SIGNATURE = `0x${"ab".repeat(65)}`;
  const RESOURCE_URL = "https://api.example.com/paid-endpoint";

  /** A ClientEvmSigner double that records the typed data it is handed. */
  function fakeSigner() {
    const calls: Record<string, unknown>[] = [];
    const signer = {
      address: FROM,
      signTypedData: (message: Record<string, unknown>) => {
        calls.push(message);
        return Promise.resolve(SIGNATURE);
      },
    };
    return { signer: signer as unknown as ClientEvmSigner, calls };
  }

  it("builds the requirements from the checked quote and the rail", () => {
    expect(buildPaymentRequirements(quote)).toEqual({
      scheme: "exact",
      network: "eip155:8453",
      amount: "10000",
      asset: USDC,
      payTo: PAYEE,
      maxTimeoutSeconds: 300,
      extra: { name: "USD Coin", version: "2" },
    });
  });

  it("wraps the signed payload with resource and accepted requirements", async () => {
    const { signer } = fakeSigner();
    const beforeSec = Math.floor(Date.now() / 1000);
    const { header, authorization } = await buildPaymentHeader({
      quote,
      resourceUrl: RESOURCE_URL,
      signer,
    });
    const afterSec = Math.floor(Date.now() / 1000);

    const decoded = JSON.parse(
      Buffer.from(header, "base64").toString("utf-8")
    ) as {
      x402Version: number;
      resource: { url: string };
      accepted: Record<string, unknown>;
      payload: {
        signature: string;
        authorization: Record<string, unknown>;
      };
    };
    expect(decoded.x402Version).toBe(2);
    expect(decoded.resource).toEqual({ url: RESOURCE_URL });
    // Without `accepted`, a compliant seller matches no requirement and
    // answers 402 again; this is the field the payload exists to carry.
    // It is the seller's checked entry echoed unchanged, which here has
    // the same shape as the rail-built requirements.
    expect(decoded.accepted).toEqual(quote.requirement);
    expect(decoded.accepted).toEqual(buildPaymentRequirements(quote));
    expect(decoded.payload.signature).toBe(SIGNATURE);
    expect(decoded.payload.authorization).toEqual(authorization);
    expect(authorization.from).toBe(FROM);
    expect(authorization.to).toBe(PAYEE);
    expect(authorization.value).toBe("10000");
    expect(authorization.validAfter).toBe("0");
    const validBefore = Number(authorization.validBefore);
    expect(validBefore).toBeGreaterThanOrEqual(beforeSec + 300);
    expect(validBefore).toBeLessThanOrEqual(afterSec + 300);
    expect(authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("hands the signer typed data built from the rail, not the seller", async () => {
    const { signer, calls } = fakeSigner();
    await buildPaymentHeader({ quote, resourceUrl: RESOURCE_URL, signer });
    expect(calls).toHaveLength(1);
    const typedData = calls[0] as unknown as {
      domain: Record<string, unknown>;
      primaryType: string;
      message: Record<string, unknown>;
    };
    expect(typedData.primaryType).toBe("TransferWithAuthorization");
    expect(typedData.domain).toEqual({
      name: "USD Coin",
      version: "2",
      chainId: 8453,
      verifyingContract: BASE_RAIL.asset,
    });
    // The scheme checksums the addresses it puts in the message.
    expect(String(typedData.message.from).toLowerCase()).toBe(
      FROM.toLowerCase()
    );
    expect(typedData.message.to).toBe(PAYEE);
    expect(typedData.message.value).toBe(BigInt(10_000));
  });

  it("never lets a seller-supplied asset reach the signature", () => {
    // An accepts entry naming any other asset (here a deadbeef contract)
    // is refused by checkQuote, so it can never become the verifying
    // contract of a signed authorization.
    const result = checkQuote(
      v2Body([
        exactRequirement({
          asset: "0x00000000000000000000000000000000deadbeef",
        }),
      ]),
      { maxPriceUsdc: "1" }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("NO_ACCEPTABLE_REQUIREMENT");
    }
  });

  it("mints a fresh random nonce per payment", async () => {
    const a = await buildPaymentHeader({
      quote,
      resourceUrl: RESOURCE_URL,
      signer: fakeSigner().signer,
    });
    const b = await buildPaymentHeader({
      quote,
      resourceUrl: RESOURCE_URL,
      signer: fakeSigner().signer,
    });
    expect(a.authorization.nonce).not.toBe(b.authorization.nonce);
  });

  it("echoes the seller's entry as accepted, case and all", async () => {
    // The seller sent the asset lowercase; checkQuote accepts it
    // case-insensitively, and `accepted` must carry it back exactly as
    // sent or the seller's field-by-field match fails. The signature
    // still comes from the rail (checksummed verifying contract above).
    const checked = checkQuote(
      v2Body([exactRequirement({ asset: USDC.toLowerCase() })]),
      { maxPriceUsdc: "1" }
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) {
      return;
    }
    const { header } = await buildPaymentHeader({
      quote: checked.quote,
      resourceUrl: RESOURCE_URL,
      signer: fakeSigner().signer,
    });
    const decoded = JSON.parse(
      Buffer.from(header, "base64").toString("utf-8")
    ) as { accepted: Record<string, unknown> };
    expect(decoded.accepted).toEqual({
      ...exactRequirement(),
      asset: USDC.toLowerCase(),
    });
  });

  it("passes the seller's own findMatchingRequirements check", async () => {
    // The exact check a compliant seller runs on the payload: the
    // encoded header, decoded and matched against the seller's
    // requirements with @x402/core's resource server.
    const sellerEntry = exactRequirement({
      asset: USDC.toLowerCase(),
    }) as unknown as PaymentRequirements;
    const checked = checkQuote(v2Body([sellerEntry]), { maxPriceUsdc: "1" });
    expect(checked.ok).toBe(true);
    if (!checked.ok) {
      return;
    }
    const { header } = await buildPaymentHeader({
      quote: checked.quote,
      resourceUrl: RESOURCE_URL,
      signer: fakeSigner().signer,
    });
    const payload = decodePaymentSignatureHeader(header);
    const server = new x402ResourceServer();
    expect(server.findMatchingRequirements([sellerEntry], payload)).toEqual(
      sellerEntry
    );

    // The pre-fix behaviour fails this check: an `accepted` rebuilt from
    // the rail (checksummed asset in place of the seller's lowercase)
    // matches nothing, and the seller answers 402 after the signed
    // authorization was already sent.
    const rebuilt = {
      ...payload,
      accepted: buildPaymentRequirements(checked.quote),
    };
    expect(
      server.findMatchingRequirements([sellerEntry], rebuilt)
    ).toBeUndefined();
  });
});

describe("decodePaymentRequiredHeader", () => {
  it("decodes a base64 payment-required header", () => {
    const required = { x402Version: 2, accepts: [exactRequirement()] };
    const header = Buffer.from(JSON.stringify(required), "utf-8").toString(
      "base64"
    );
    expect(decodePaymentRequiredHeader(header)).toEqual(required);
  });

  it("returns null for absent or undecodable headers", () => {
    expect(decodePaymentRequiredHeader(null)).toBeNull();
    expect(decodePaymentRequiredHeader("")).toBeNull();
    expect(decodePaymentRequiredHeader("!!!not-json!!!")).toBeNull();
  });
});
