import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// The charge asks the signing check now. Stubbed to a pass: this file is
// about the claim, the settle and the recording, and policy has its own suites.
vi.mock("@/lib/policy/signing-guard", () => ({
  assertSigningAllowed: (...a: unknown[]) => assertSigningAllowed(...a),
  assertSigningAllowedForPayload: () => Promise.resolve(),
}));

// --- On-chain settlement plumbing: drive settleViaFacilitator's outcome. ---
const facilitatorSettle = vi.fn();
vi.mock("@/lib/payments/x402/server", () => ({
  facilitatorClient: { settle: (...a: unknown[]) => facilitatorSettle(...a) },
}));
vi.mock("@x402/evm/exact/client", () => ({
  ExactEvmScheme: class {
    createPaymentPayload() {
      return Promise.resolve({ x402Version: 2, payload: {} });
    }
  },
}));
vi.mock("@/lib/agentic-wallet/sign-typed-data", () => ({
  signTypedDataWithTurnkey: vi.fn(async () => "0xsig"),
}));
vi.mock("@/lib/agentic-wallet/constants", () => ({
  USDC_BASE_ADDRESS: "0xusdc",
}));
vi.mock("@/lib/address-utils", () => ({
  toChecksumAddress: (address: string) => address,
}));

// --- Config / wallet / pricing / treasury, driven per test via state. ---
const state = vi.hoisted(() => ({
  config: {
    chainId: 8453,
    dailyCapRaw: "1000000",
    periodCapRaw: "1000000",
    startedAt: new Date("2026-01-01T00:00:00Z"),
  },
  wallet: null as null | {
    turnkeySubOrgId: string | null;
    walletAddress: string;
  },
  price: BigInt(10_000),
  treasury: null as string | null,
}));
vi.mock("@/lib/billing/payg/config-store", () => ({
  getPaygSettings: vi.fn(async () => state.config),
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWallet: vi.fn(async () => state.wallet),
}));
vi.mock("@/lib/billing/payg/pricing", () => ({
  getPaygExecutionPriceRaw: vi.fn(() => state.price),
}));
vi.mock("@/lib/billing/payg/treasury", () => ({
  getPaygTreasuryOrNull: vi.fn(() => state.treasury),
}));

// The balance pre-check runs before the claim; never let it reach the network.
const hasSufficientUsdc = vi.fn();
vi.mock("@/lib/billing/payg/balance", () => ({
  hasSufficientUsdc: (...a: unknown[]) => hasSufficientUsdc(...a),
}));

const logSystemError = vi.fn();
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemError: (...a: unknown[]) => logSystemError(...a),
}));

// --- Payments helpers: spies configured per test. ---
const findPaygPayment = vi.fn();
const claimPaygPayment = vi.fn();
const getPaygSpentRaw = vi.fn();
const markPaygPaymentSettled = vi.fn();
const releasePaygClaim = vi.fn();
const assertSigningAllowed = vi.fn();
const payPaygClaimWithCredit = vi.fn();
vi.mock("@/lib/billing/payg/payments", () => ({
  payPaygClaimWithCredit: (...a: unknown[]) => payPaygClaimWithCredit(...a),
  findPaygPayment: (...a: unknown[]) => findPaygPayment(...a),
  claimPaygPayment: (...a: unknown[]) => claimPaygPayment(...a),
  getPaygSpentRaw: (...a: unknown[]) => getPaygSpentRaw(...a),
  markPaygPaymentSettled: (...a: unknown[]) => markPaygPaymentSettled(...a),
  releasePaygClaim: (...a: unknown[]) => releasePaygClaim(...a),
}));

import { autopayForExecution } from "@/lib/billing/payg/autopay";

const PARAMS = { organizationId: "org_1", executionId: "exec_1" };

beforeEach(() => {
  vi.clearAllMocks();
  // Caps well above the per-execution price, so only the tests that set a
  // tighter cap exercise the guard.
  state.config = {
    chainId: 8453,
    dailyCapRaw: "1000000",
    periodCapRaw: "1000000",
    startedAt: new Date("2026-01-01T00:00:00Z"),
  };
  state.wallet = { turnkeySubOrgId: "sub_1", walletAddress: "0xabc" };
  state.price = BigInt(10_000);
  state.treasury = "0xtreasury";
  // Defaults: no prior row, claim wins, no reserved spend, settlement succeeds.
  findPaygPayment.mockResolvedValue(null);
  claimPaygPayment.mockResolvedValue(true);
  getPaygSpentRaw.mockResolvedValue(BigInt(0));
  markPaygPaymentSettled.mockResolvedValue(true);
  releasePaygClaim.mockResolvedValue(undefined);
  assertSigningAllowed.mockResolvedValue(undefined);
  payPaygClaimWithCredit.mockResolvedValue({ kind: "none" });
  facilitatorSettle.mockResolvedValue({ success: true, transaction: "0xtx" });
  hasSufficientUsdc.mockResolvedValue(true);
});

describe("autopayForExecution claim-before-settle", () => {
  it("claims a pending row, settles, then marks it settled", async () => {
    const order: string[] = [];
    claimPaygPayment.mockImplementation(() => {
      order.push("claim");
      return Promise.resolve(true);
    });
    facilitatorSettle.mockImplementation(() => {
      order.push("settle");
      return Promise.resolve({ success: true, transaction: "0xtx" });
    });

    const result = await autopayForExecution(PARAMS);

    // The row is claimed as pending BEFORE the on-chain transfer.
    expect(order).toEqual(["claim", "settle"]);
    expect(claimPaygPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org_1",
        executionId: "exec_1",
        amountRaw: "10000",
        status: "pending",
      })
    );
    expect(markPaygPaymentSettled).toHaveBeenCalledWith(
      "org_1",
      "exec_1",
      "0xtx"
    );
    expect(releasePaygClaim).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      txHash: "0xtx",
      amountRaw: BigInt(10_000),
    });
  });

  it("returns the recorded tx without re-settling when already settled", async () => {
    findPaygPayment.mockResolvedValue({
      txHash: "0xprev",
      amountRaw: "10000",
      status: "settled",
    });

    const result = await autopayForExecution(PARAMS);

    expect(claimPaygPayment).not.toHaveBeenCalled();
    expect(facilitatorSettle).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      txHash: "0xprev",
      amountRaw: BigInt(10_000),
    });
  });

  it("refuses without re-settling when a pending row already exists", async () => {
    // A pending row means another attempt is mid-settle or crashed after
    // settling; re-settling would double-charge (x402 uses a fresh nonce).
    findPaygPayment.mockResolvedValue({
      txHash: null,
      amountRaw: "10000",
      status: "pending",
    });

    const result = await autopayForExecution(PARAMS);

    expect(claimPaygPayment).not.toHaveBeenCalled();
    expect(facilitatorSettle).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: "payment_failed" });
  });

  it("backs off without settling when a concurrent caller won the claim", async () => {
    findPaygPayment
      .mockResolvedValueOnce(null) // initial idempotency check: nothing yet
      .mockResolvedValueOnce({
        txHash: "0xother",
        amountRaw: "10000",
        status: "settled",
      }); // the winner's settled row
    claimPaygPayment.mockResolvedValue(false); // lost the insert race

    const result = await autopayForExecution(PARAMS);

    expect(facilitatorSettle).not.toHaveBeenCalled();
    expect(releasePaygClaim).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      txHash: "0xother",
      amountRaw: BigInt(10_000),
    });
  });

  it("releases the claim and returns daily_cap when the reserved total exceeds the daily cap", async () => {
    state.config = {
      chainId: 8453,
      dailyCapRaw: "10000",
      periodCapRaw: "1000000",
      startedAt: new Date("2026-01-01T00:00:00Z"),
    };
    getPaygSpentRaw.mockResolvedValue(BigInt(20_000)); // reserved (incl. claim) > cap

    const result = await autopayForExecution(PARAMS);

    expect(claimPaygPayment).toHaveBeenCalledTimes(1);
    expect(getPaygSpentRaw).toHaveBeenCalledWith(
      "org_1",
      expect.any(Date),
      undefined,
      { includePending: true }
    );
    expect(releasePaygClaim).toHaveBeenCalledWith("org_1", "exec_1");
    expect(facilitatorSettle).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: "daily_cap" });
  });

  it("releases the claim and returns period_cap when the reserved total exceeds the period cap", async () => {
    state.config = {
      chainId: 8453,
      dailyCapRaw: "1000000",
      periodCapRaw: "10000",
      startedAt: new Date("2026-01-01T00:00:00Z"),
    };
    getPaygSpentRaw.mockResolvedValue(BigInt(20_000));

    const result = await autopayForExecution(PARAMS);

    expect(releasePaygClaim).toHaveBeenCalledWith("org_1", "exec_1");
    expect(facilitatorSettle).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: "period_cap" });
  });

  // A cap of 0 means spend nothing. It is refused before the claim, so it holds
  // even when the reserved total reads as 0 (an empty window), which is what a
  // "reserved > cap" comparison alone would let through.
  it("blocks on a daily cap of 0 without claiming, even with zero reserved", async () => {
    state.config = {
      chainId: 8453,
      dailyCapRaw: "0",
      periodCapRaw: "1000000",
      startedAt: new Date("2026-01-01T00:00:00Z"),
    };
    getPaygSpentRaw.mockResolvedValue(BigInt(0));

    const result = await autopayForExecution(PARAMS);

    expect(claimPaygPayment).not.toHaveBeenCalled();
    expect(facilitatorSettle).not.toHaveBeenCalled();
    expect(markPaygPaymentSettled).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: "daily_cap" });
  });

  it("blocks on a period cap of 0 without claiming, even with zero reserved", async () => {
    state.config = {
      chainId: 8453,
      dailyCapRaw: "1000000",
      periodCapRaw: "0",
      startedAt: new Date("2026-01-01T00:00:00Z"),
    };
    getPaygSpentRaw.mockResolvedValue(BigInt(0));

    const result = await autopayForExecution(PARAMS);

    expect(claimPaygPayment).not.toHaveBeenCalled();
    expect(facilitatorSettle).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: "period_cap" });
  });

  it("releases the claim and records nothing when settlement fails", async () => {
    facilitatorSettle.mockResolvedValue({
      success: false,
      errorReason: "insufficient balance",
    });

    const result = await autopayForExecution(PARAMS);

    expect(releasePaygClaim).toHaveBeenCalledWith("org_1", "exec_1");
    expect(markPaygPaymentSettled).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: "insufficient_funds" });
  });
});

describe("autopayForExecution recording a transfer", () => {
  const UNRECORDED_LABELS = {
    execution_id: "exec_1",
    organization_id: "org_1",
    tx_hash: "0xtx",
    amount_raw: "10000",
    chain_id: "8453",
    wallet_address: "0xabc",
  };

  it("logs that a settled transfer was not recorded on its charge, with the execution, org, tx, amount, chain and payer when no pending charge was left to record it", async () => {
    markPaygPaymentSettled.mockResolvedValue(false);

    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({
      ok: true,
      txHash: "0xtx",
      amountRaw: BigInt(10_000),
    });
    expect(logSystemError).toHaveBeenCalledTimes(1);
    expect(logSystemError).toHaveBeenCalledWith(
      "billing",
      "[PAYG] A settled transfer was not recorded on its charge",
      expect.any(Error),
      UNRECORDED_LABELS
    );
  });

  it("logs the same system error with the thrown error and rethrows it when the settle write throws after the transfer", async () => {
    const dbDown = new Error("connection terminated");
    markPaygPaymentSettled.mockRejectedValue(dbDown);

    await expect(autopayForExecution(PARAMS)).rejects.toBe(dbDown);

    expect(facilitatorSettle).toHaveBeenCalledTimes(1);
    expect(logSystemError).toHaveBeenCalledTimes(1);
    expect(logSystemError).toHaveBeenCalledWith(
      "billing",
      "[PAYG] A settled transfer was not recorded on its charge",
      dbDown,
      UNRECORDED_LABELS
    );
    expect(releasePaygClaim).not.toHaveBeenCalled();
  });

  it("stays quiet when the transfer was recorded", async () => {
    await autopayForExecution(PARAMS);

    expect(logSystemError).not.toHaveBeenCalled();
  });
});

describe("autopayForExecution balance pre-check", () => {
  it("blocks an unfunded wallet before signing, after the credit could not pay, and releases its claim", async () => {
    hasSufficientUsdc.mockResolvedValue(false);

    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({ ok: false, reason: "insufficient_funds" });
    expect(payPaygClaimWithCredit).toHaveBeenCalledTimes(1);
    expect(releasePaygClaim).toHaveBeenCalledWith("org_1", "exec_1");
    expect(facilitatorSettle).not.toHaveBeenCalled();
  });

  it("checks the balance against the per-execution price and payer", async () => {
    await autopayForExecution(PARAMS);

    expect(hasSufficientUsdc).toHaveBeenCalledWith({
      payerAddress: "0xabc",
      amountRaw: BigInt(10_000),
      chainId: 8453,
    });
  });

  it("settles as before when the balance is unknown", async () => {
    hasSufficientUsdc.mockResolvedValue(null);

    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({
      ok: true,
      txHash: "0xtx",
      amountRaw: BigInt(10_000),
    });
    expect(facilitatorSettle).toHaveBeenCalled();
  });
});

describe("autopayForExecution credit", () => {
  it("pays with an owed charge after the claim and caps, with no balance read and no transfer", async () => {
    payPaygClaimWithCredit.mockResolvedValue({
      kind: "credited",
      creditId: "owed_1",
    });

    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({
      ok: true,
      txHash: null,
      amountRaw: BigInt(10_000),
    });
    expect(claimPaygPayment).toHaveBeenCalledTimes(1);
    expect(getPaygSpentRaw).toHaveBeenCalled();
    expect(payPaygClaimWithCredit).toHaveBeenCalledWith({
      organizationId: "org_1",
      executionId: "exec_1",
      chainId: 8453,
      amountRaw: BigInt(10_000),
    });
    expect(hasSufficientUsdc).not.toHaveBeenCalled();
    expect(facilitatorSettle).not.toHaveBeenCalled();
    expect(markPaygPaymentSettled).not.toHaveBeenCalled();
    expect(releasePaygClaim).not.toHaveBeenCalled();
  });

  it("with no usable owed charge, reads the balance and transfers as usual", async () => {
    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({
      ok: true,
      txHash: "0xtx",
      amountRaw: BigInt(10_000),
    });
    expect(hasSufficientUsdc).toHaveBeenCalledTimes(1);
    expect(facilitatorSettle).toHaveBeenCalledTimes(1);
  });

  it("a claim that is no longer pending is refused, never transferred", async () => {
    payPaygClaimWithCredit.mockResolvedValue({ kind: "claim_gone" });

    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({ ok: false, reason: "payment_failed" });
    expect(hasSufficientUsdc).not.toHaveBeenCalled();
    expect(facilitatorSettle).not.toHaveBeenCalled();
    expect(markPaygPaymentSettled).not.toHaveBeenCalled();
  });

  it("a credit claim that fails transfers only while the claim is still pending", async () => {
    payPaygClaimWithCredit.mockRejectedValue(new Error("connection lost"));
    findPaygPayment.mockResolvedValueOnce(null).mockResolvedValueOnce({
      txHash: null,
      amountRaw: "10000",
      status: "pending",
      creditedFromId: null,
    });

    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({
      ok: true,
      txHash: "0xtx",
      amountRaw: BigInt(10_000),
    });
    expect(facilitatorSettle).toHaveBeenCalledTimes(1);
  });

  it("a credit claim that failed after it was paid by credit never transfers on top", async () => {
    payPaygClaimWithCredit.mockRejectedValue(new Error("connection lost"));
    findPaygPayment.mockResolvedValueOnce(null).mockResolvedValueOnce({
      txHash: null,
      amountRaw: "10000",
      status: "settled",
      creditedFromId: "owed_1",
    });

    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({
      ok: true,
      txHash: null,
      amountRaw: BigInt(10_000),
    });
    expect(facilitatorSettle).not.toHaveBeenCalled();
  });

  it("a credit claim that failed with the row unreadable is refused, never transferred", async () => {
    payPaygClaimWithCredit.mockRejectedValue(new Error("connection lost"));
    findPaygPayment
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("still down"));

    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({ ok: false, reason: "payment_failed" });
    expect(facilitatorSettle).not.toHaveBeenCalled();
  });

  it("an execution already paid, by credit, owed back or credited onward, is never charged again", async () => {
    const rows = [
      { txHash: null, status: "settled", creditedFromId: "owed_1" },
      { txHash: "0xprev", status: "refund_due", creditedFromId: null },
      { txHash: null, status: "refund_due", creditedFromId: "owed_1" },
      { txHash: "0xprev", status: "credited", creditedFromId: null },
    ];
    for (const row of rows) {
      findPaygPayment.mockResolvedValueOnce({ amountRaw: "10000", ...row });
      expect(await autopayForExecution(PARAMS)).toEqual({
        ok: true,
        txHash: row.txHash,
        amountRaw: BigInt(10_000),
      });
    }
    expect(claimPaygPayment).not.toHaveBeenCalled();
    expect(facilitatorSettle).not.toHaveBeenCalled();
  });

  it("a settled row with neither a transfer nor a credit is still refused", async () => {
    findPaygPayment.mockResolvedValueOnce({
      txHash: null,
      amountRaw: "10000",
      status: "settled",
      creditedFromId: null,
    });

    expect(await autopayForExecution(PARAMS)).toEqual({
      ok: false,
      reason: "payment_failed",
    });
  });
});

/**
 * The charge moves the organization's own USDC out of its own wallet, so the
 * rules that govern that wallet are asked about it like any other transfer.
 */
describe("autopayForExecution against the organization's own rules", () => {
  it("does not settle a charge the organization's policy refuses", async () => {
    assertSigningAllowed.mockRejectedValue(new Error("refused"));

    const result = await autopayForExecution(PARAMS);

    expect(result).toEqual({ ok: false, reason: "policy_denied" });
    // The claim is given back, so a refused charge leaves no row held open.
    expect(releasePaygClaim).toHaveBeenCalled();
  });

  it("asks about the paying wallet and the treasury it would pay", async () => {
    await autopayForExecution(PARAMS);

    expect(assertSigningAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: PARAMS.organizationId }),
      expect.objectContaining({
        from: expect.any(String),
        to: expect.any(String),
      })
    );
  });
});
