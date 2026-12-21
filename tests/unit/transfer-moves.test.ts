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

import {
  planTransferMoves,
  TRANSFER_MOVE_KINDS,
  TransferMoveError,
} from "@/lib/org/transfer-moves";

const PARAMS = {
  organizationId: "org_1",
  previousOwnerUserId: "u_owner",
  newOwnerUserId: "u_admin",
};
const BILLING = { customerId: "cus_1", from: "alex@x.io", to: "sam@x.io" };
const WALLET_1 = { subOrgId: "sub_1", from: "alex@x.io", to: "sam@x.io" };
const WALLET_2 = { subOrgId: "sub_2", from: "old@x.io", to: "sam@x.io" };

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
    expect(moves.map(({ kind, from, to }) => ({ kind, from, to }))).toEqual([
      {
        kind: TRANSFER_MOVE_KINDS.billingEmail,
        from: "alex@x.io",
        to: "sam@x.io",
      },
      {
        kind: TRANSFER_MOVE_KINDS.walletEmail,
        from: "alex@x.io",
        to: "sam@x.io",
      },
      {
        kind: TRANSFER_MOVE_KINDS.walletEmail,
        from: "old@x.io",
        to: "sam@x.io",
      },
    ]);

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

  it("fails as a provider error when either provider cannot be read", async () => {
    const cause = new Error("turnkey down");
    planWalletEmailMoves.mockRejectedValue(cause);

    const error = await planTransferMoves(PARAMS).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransferMoveError);
    expect((error as TransferMoveError).cause).toBe(cause);
  });

  it("fails an apply as a provider error, so the route logs it as one", async () => {
    const cause = new Error("stripe timeout");
    applyBillingEmailMove.mockRejectedValue(cause);
    const [billing] = await planTransferMoves(PARAMS);

    const error = await billing.apply().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransferMoveError);
    expect((error as TransferMoveError).cause).toBe(cause);
  });
});
