import { describe, expect, it } from "vitest";
import { readableShortfall } from "@/lib/org-wallets/amount";

const ETH = 18;
const USDC = 6;

/** How a needed amount reads (rounded up), beside an empty wallet. */
function needed(raw: string | number, decimals = ETH): string {
  return readableShortfall(BigInt(0), BigInt(raw), decimals).needed;
}

describe("readableShortfall", () => {
  it("keeps up to 4 decimals, rounds the need up and drops trailing zeros", () => {
    expect(needed("1234560000000000000")).toBe("1.2346");
    expect(needed("50000000000000000000")).toBe("50");
    expect(needed("1500000000000000000")).toBe("1.5");
    expect(needed(1_500_000, USDC)).toBe("1.5");
  });

  it("keeps 4 significant digits below 1, so a small need is not 0", () => {
    expect(needed("11234567890123")).toBe("0.00001124");
    // Fewer digits than that: the exact amount.
    expect(needed(12, USDC)).toBe("0.000012");
    expect(needed(1234, 2)).toBe("12.34");
    expect(needed(5, 0)).toBe("5");
  });

  it("never shows what a wallet holds and needs as the same number", () => {
    // 25 held, 25.0000021 needed: needed rounds up, so the two differ.
    expect(
      readableShortfall(
        BigInt("25000000000000000000"),
        BigInt("25000002100000000000"),
        ETH
      )
    ).toEqual({ held: "25", needed: "25.0001" });
    expect(
      readableShortfall(
        BigInt("1000000000000000000"),
        BigInt("1000000000000000001"),
        ETH
      )
    ).toEqual({ held: "1", needed: "1.0001" });
    // A dust balance reads as 0 at the need's precision.
    expect(
      readableShortfall(BigInt(1), BigInt("1234560000000000000"), ETH)
    ).toEqual({ held: "0", needed: "1.2346" });
  });
});
