import { describe, expect, it } from "vitest";
import { sentEveryFactor } from "@/lib/mfa/step-up-policy";

describe("sentEveryFactor", () => {
  it("needs a 6-digit authenticator code", () => {
    expect(sentEveryFactor(["totp"], { code: "123456" })).toBe(true);
    expect(sentEveryFactor(["totp"], { code: " 123456 " })).toBe(true);
    expect(sentEveryFactor(["totp"], { code: "12345" })).toBe(false);
    expect(sentEveryFactor(["totp"], { code: "abcdef" })).toBe(false);
    expect(sentEveryFactor(["totp"], {})).toBe(false);
  });

  it("needs a signature too when the wallet factor is required", () => {
    const required = ["wallet", "totp"] as const;
    expect(sentEveryFactor([...required], { code: "123456" })).toBe(false);
    expect(
      sentEveryFactor([...required], { code: "123456", signature: " " })
    ).toBe(false);
    expect(
      sentEveryFactor([...required], { code: "123456", signature: "0xsig" })
    ).toBe(true);
  });
});
