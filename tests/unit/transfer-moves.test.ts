import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  planBillingEmailMove,
  applyBillingEmailMove,
  revertBillingEmailMove,
  planWalletEmailMoves,
  applyWalletEmailMove,
  revertWalletEmailMove,
} = vi.hoisted(() => ({
  planBillingEmailMove: vi.fn(),
  applyBillingEmailMove: vi.fn(),
  revertBillingEmailMove: vi.fn(),
  planWalletEmailMoves: vi.fn(),
  applyWalletEmailMove: vi.fn(),
  revertWalletEmailMove: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/org/transfer-billing", () => ({
  planBillingEmailMove,
  applyBillingEmailMove,
  revertBillingEmailMove,
}));
vi.mock("@/lib/org/transfer-wallet-email", () => ({
  planWalletEmailMoves,
  applyWalletEmailMove,
  revertWalletEmailMove,
}));

import { planTransferMoves } from "@/lib/org/transfer-moves";

const PARAMS = {
  organizationId: "org_1",
  previousOwnerUserId: "u_owner",
  newOwnerUserId: "u_admin",
};
const BILLING = { customerId: "cus_1" };
const WALLET_1 = { subOrgId: "sub_1" };
const WALLET_2 = { subOrgId: "sub_2" };

beforeEach(() => {
  vi.clearAllMocks();
  planBillingEmailMove.mockResolvedValue(BILLING);
  planWalletEmailMoves.mockResolvedValue([WALLET_1, WALLET_2]);
});

describe("planTransferMoves", () => {
  it("plans billing first, then each wallet, and wires their apply and revert", async () => {
    const moves = await planTransferMoves(PARAMS);

    expect(planBillingEmailMove).toHaveBeenCalledWith(PARAMS);
    expect(planWalletEmailMoves).toHaveBeenCalledWith(PARAMS);
    expect(moves).toHaveLength(3);

    for (const move of moves) {
      await move.apply();
      await move.revert();
    }
    expect(applyBillingEmailMove).toHaveBeenCalledWith(BILLING);
    expect(revertBillingEmailMove).toHaveBeenCalledWith(BILLING);
    expect(applyWalletEmailMove.mock.calls).toEqual([[WALLET_1], [WALLET_2]]);
    expect(revertWalletEmailMove.mock.calls).toEqual([[WALLET_1], [WALLET_2]]);
  });

  it("plans nothing when neither email moves", async () => {
    planBillingEmailMove.mockResolvedValue(null);
    planWalletEmailMoves.mockResolvedValue([]);

    expect(await planTransferMoves(PARAMS)).toEqual([]);
  });

  it("fails when either provider cannot be read", async () => {
    planWalletEmailMoves.mockRejectedValue(new Error("turnkey down"));

    await expect(planTransferMoves(PARAMS)).rejects.toThrow("turnkey down");
  });
});
