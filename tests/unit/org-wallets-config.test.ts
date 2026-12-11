import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { maxOrgEvmWallets } from "@/lib/org-wallets/config";

describe("maxOrgEvmWallets", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("allows one wallet when the setting is unset", () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "");
    expect(maxOrgEvmWallets()).toBe(1);
  });

  it("reads a whole number, the primary included", () => {
    for (const [raw, cap] of [
      ["1", 1],
      ["5", 5],
      [" 3 ", 3],
    ] as const) {
      vi.stubEnv("MAX_ORG_EVM_WALLETS", raw);
      expect(maxOrgEvmWallets()).toBe(cap);
    }
  });

  it("falls back to one wallet on anything else", () => {
    for (const raw of [
      "0",
      "-2",
      "2.5",
      "five",
      "1e3",
      "99999999999999999999",
    ]) {
      vi.stubEnv("MAX_ORG_EVM_WALLETS", raw);
      expect(maxOrgEvmWallets()).toBe(1);
    }
  });
});
