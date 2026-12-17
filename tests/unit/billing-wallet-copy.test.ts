import { describe, expect, it } from "vitest";
import {
  evmWalletDowngradeWarning,
  evmWalletsDowngradeRule,
  evmWalletsValue,
  offersMoreEvmWallets,
} from "@/lib/billing/wallet-copy";

describe("EVM wallets pricing copy", () => {
  it("shows the row only when the installation offers more than one", () => {
    expect(offersMoreEvmWallets(undefined)).toBe(false);
    expect(offersMoreEvmWallets({ cap: 1, count: 1 })).toBe(false);
    expect(offersMoreEvmWallets({ cap: 5, count: 1 })).toBe(true);
  });

  it("gives one wallet below Enterprise and the cap on Enterprise", () => {
    expect(evmWalletsValue("free", 5)).toBe("1");
    expect(evmWalletsValue("business", 5)).toBe("1");
    expect(evmWalletsValue("enterprise", 5)).toBe("Up to 5");
  });

  it("names the plan in the downgrade rule when it is known", () => {
    expect(evmWalletsDowngradeRule()).toBe(
      "They stay, but you cannot add more on your plan."
    );
    expect(evmWalletsDowngradeRule("pro")).toMatch(/on the Pro plan\.$/);
  });

  it("warns only when leaving Enterprise with extra wallets", () => {
    const two = { cap: 5, count: 2 };
    expect(evmWalletDowngradeWarning("enterprise", "business", two)).toMatch(
      /^You have 2 EVM wallets\. They stay, but you cannot add more on the Business plan\.$/
    );
    expect(
      evmWalletDowngradeWarning("enterprise", "pro", { cap: 5, count: 1 })
    ).toBeNull();
    expect(evmWalletDowngradeWarning("business", "pro", two)).toBeNull();
    expect(
      evmWalletDowngradeWarning("enterprise", "enterprise", two)
    ).toBeNull();
    expect(
      evmWalletDowngradeWarning("enterprise", "free", undefined)
    ).toBeNull();
  });
});
