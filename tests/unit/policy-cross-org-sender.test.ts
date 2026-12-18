import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const {
  walletOwnership,
  enforcePolicy,
  resolveCallCapability,
  consumeReceiptRows,
} = vi.hoisted(() => ({
  walletOwnership: vi.fn(),
  enforcePolicy: vi.fn(),
  resolveCallCapability: vi.fn(),
  consumeReceiptRows: vi.fn(),
}));

vi.mock("@/lib/policy/wallet-owner", () => ({ walletOwnership }));
vi.mock("@/lib/policy/guard", () => ({ enforcePolicy }));
vi.mock("@/lib/policy/catalog/call-capability", () => ({
  resolveCallCapability,
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: consumeReceiptRows }) }),
    }),
    update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
  },
}));

import { assertSigningAllowed } from "@/lib/policy/signing-guard";

/**
 * Whose money is being spent is asked before anything about the target. A rule
 * about what one organization may do says nothing about a wallet another
 * organization owns, and the owning organization has not been consulted.
 */

const OURS = "0x1111111111111111111111111111111111111111";
const TARGET = "0x2222222222222222222222222222222222222222";

describe("a signature whose sender belongs to another organization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    consumeReceiptRows.mockResolvedValue([]);
    resolveCallCapability.mockResolvedValue("contract.write");
    enforcePolicy.mockResolvedValue({
      blocked: false,
      decision: { reason: "unmanaged", matched: [], policyVersion: 1 },
    });
  });

  it("is refused, and the policy is never asked the wrong question", async () => {
    walletOwnership.mockResolvedValue({
      kind: "organization",
      organizationId: "org_other",
    });

    await expect(
      assertSigningAllowed(
        { organizationId: "org_mine", chainId: 8453 },
        { from: OURS, to: TARGET, value: BigInt(1), data: null }
      )
    ).rejects.toThrow();

    // Asking org_mine's policy set about org_other's wallet would answer a
    // question nobody posed, so it must not be asked at all.
    expect(enforcePolicy).not.toHaveBeenCalled();
  });

  it("is allowed on through when the sender is this organization's own", async () => {
    walletOwnership.mockResolvedValue({
      kind: "organization",
      organizationId: "org_mine",
    });

    await assertSigningAllowed(
      { organizationId: "org_mine", chainId: 8453 },
      { from: OURS, to: TARGET, value: BigInt(1), data: null }
    );

    expect(enforcePolicy).toHaveBeenCalled();
  });

  it("still judges a payload that names no sender", async () => {
    await assertSigningAllowed(
      { organizationId: "org_mine", chainId: 8453 },
      { to: TARGET, value: BigInt(1), data: null }
    );

    expect(walletOwnership).not.toHaveBeenCalled();
    expect(enforcePolicy).toHaveBeenCalled();
  });

  it("judges an address KeeperHub holds for nobody on its rules alone", async () => {
    // An external counterparty is not a wallet here, so there is no other
    // organization whose rules were skipped.
    walletOwnership.mockResolvedValue({ kind: "none" });

    await assertSigningAllowed(
      { organizationId: "org_mine", chainId: 8453 },
      { from: OURS, to: TARGET, value: BigInt(1), data: null }
    );

    expect(enforcePolicy).toHaveBeenCalled();
  });

  it("refuses an address two organizations both claim", async () => {
    walletOwnership.mockResolvedValue({ kind: "ambiguous" });

    await expect(
      assertSigningAllowed(
        { organizationId: "org_mine", chainId: 8453 },
        { from: OURS, to: TARGET, value: BigInt(1), data: null }
      )
    ).rejects.toThrow();

    // Reading an ambiguous owner as "nobody holds it" would let every
    // organization spend from the address.
    expect(enforcePolicy).not.toHaveBeenCalled();
  });

  it("asks about the sender before it reads a decision receipt", async () => {
    walletOwnership.mockResolvedValue({
      kind: "organization",
      organizationId: "org_other",
    });

    await expect(
      assertSigningAllowed(
        { organizationId: "org_mine", chainId: 8453 },
        { from: OURS, to: TARGET, value: BigInt(1), data: null }
      )
    ).rejects.toThrow();

    // A receipt minted by another organization's decision must not be able to
    // carry this signature past the check.
    expect(consumeReceiptRows).not.toHaveBeenCalled();
  });
});
