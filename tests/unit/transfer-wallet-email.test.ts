import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getTurnkeyRootUser,
  updateTurnkeyUserEmail,
  logSystemError,
  addedWalletUsesEmail,
  rows,
} = vi.hoisted(() => ({
  getTurnkeyRootUser: vi.fn(),
  updateTurnkeyUserEmail: vi.fn(),
  logSystemError: vi.fn(),
  addedWalletUsesEmail: vi.fn(),
  rows: {
    users: [] as Record<string, unknown>[],
    wallets: [] as Record<string, unknown>[],
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("drizzle-orm", () => ({
  and: () => undefined,
  eq: () => undefined,
}));
vi.mock("@/lib/db/schema", () => ({
  users: { table: "users" },
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: (table: { table: "users" | "wallets" }) => ({
        where: () => {
          const result = rows[table.table];
          return Object.assign(Promise.resolve(result), {
            limit: () => Promise.resolve(result),
          });
        },
      }),
    }),
  },
}));
vi.mock("@/lib/org-wallets/repository", () => ({
  addedWalletUsesEmail,
  primaryWalletSubOrgIds: () =>
    Promise.resolve(rows.wallets.map((wallet) => wallet.subOrgId)),
}));
vi.mock("@/lib/turnkey/turnkey-client", () => ({
  getTurnkeyRootUser,
  updateTurnkeyUserEmail,
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { PROVIDER: "provider" },
  logSystemError,
}));

import {
  applyWalletEmailMove,
  planWalletEmailMoves,
  revertWalletEmailMove,
} from "@/lib/org/transfer-wallet-email";

const ORG = "org_1";
const PARAMS = { organizationId: ORG, newOwnerUserId: "u_admin" };
const ADMIN = {
  email: "sam@example.com",
  emailVerified: true,
  stepUpEmail: null,
  name: "Sam Lee",
};

beforeEach(() => {
  vi.clearAllMocks();
  updateTurnkeyUserEmail.mockResolvedValue(undefined);
  addedWalletUsesEmail.mockResolvedValue(false);
  rows.users = [ADMIN];
  rows.wallets = [{ subOrgId: "sub_1" }];
  getTurnkeyRootUser.mockResolvedValue({
    userId: "tk_user",
    email: "alex@example.com",
  });
});

describe("planWalletEmailMoves", () => {
  it("moves the Turnkey email of each wallet to the new owner", async () => {
    rows.wallets = [{ subOrgId: "sub_1" }, { subOrgId: "sub_2" }];

    expect(await planWalletEmailMoves(PARAMS)).toEqual([
      {
        organizationId: ORG,
        subOrgId: "sub_1",
        userId: "tk_user",
        from: "alex@example.com",
        to: "sam@example.com",
      },
      {
        organizationId: ORG,
        subOrgId: "sub_2",
        userId: "tk_user",
        from: "alex@example.com",
        to: "sam@example.com",
      },
    ]);
  });

  it("reads a sub-org shared by two wallet rows once", async () => {
    rows.wallets = [{ subOrgId: "sub_1" }, { subOrgId: "sub_1" }];

    expect(await planWalletEmailMoves(PARAMS)).toHaveLength(1);
    expect(getTurnkeyRootUser).toHaveBeenCalledTimes(1);
  });

  it("skips a wallet already on the new owner's email", async () => {
    getTurnkeyRootUser.mockResolvedValue({
      userId: "tk_user",
      email: "Sam@Example.com",
    });

    expect(await planWalletEmailMoves(PARAMS)).toEqual([]);
  });

  it("skips a wallet with no email to put back", async () => {
    getTurnkeyRootUser.mockResolvedValue({ userId: "tk_user", email: null });

    expect(await planWalletEmailMoves(PARAMS)).toEqual([]);
  });

  it("moves nothing when the new owner has no address to show", async () => {
    rows.users = [{ ...ADMIN, emailVerified: false }];

    expect(await planWalletEmailMoves(PARAMS)).toEqual([]);
    expect(getTurnkeyRootUser).not.toHaveBeenCalled();
  });

  it("moves nothing when an added wallet already uses the new owner's email", async () => {
    addedWalletUsesEmail.mockResolvedValue(true);

    expect(await planWalletEmailMoves(PARAMS)).toEqual([]);
    expect(addedWalletUsesEmail).toHaveBeenCalledWith(
      expect.anything(),
      ORG,
      "sam@example.com"
    );
    expect(getTurnkeyRootUser).not.toHaveBeenCalled();
  });

  it("moves nothing without a Turnkey wallet", async () => {
    rows.wallets = [];

    expect(await planWalletEmailMoves(PARAMS)).toEqual([]);
  });

  it("throws when Turnkey cannot be read", async () => {
    getTurnkeyRootUser.mockRejectedValue(new Error("turnkey down"));

    await expect(planWalletEmailMoves(PARAMS)).rejects.toThrow("turnkey down");
  });
});

describe("apply and revert", () => {
  const MOVE = {
    organizationId: ORG,
    subOrgId: "sub_1",
    userId: "tk_user",
    from: "alex@example.com",
    to: "sam@example.com",
  };

  it("applies the new owner's email", async () => {
    await applyWalletEmailMove(MOVE);

    expect(updateTurnkeyUserEmail).toHaveBeenCalledWith(
      "sub_1",
      "tk_user",
      "sam@example.com"
    );
  });

  it("lets an apply failure through so the transaction rolls back", async () => {
    updateTurnkeyUserEmail.mockRejectedValue(new Error("turnkey timeout"));

    await expect(applyWalletEmailMove(MOVE)).rejects.toThrow("turnkey timeout");
  });

  it("reverts to the previous email", async () => {
    await revertWalletEmailMove(MOVE);

    expect(updateTurnkeyUserEmail).toHaveBeenCalledWith(
      "sub_1",
      "tk_user",
      "alex@example.com"
    );
    expect(logSystemError).not.toHaveBeenCalled();
  });

  it("logs a failed revert instead of hiding the original error", async () => {
    updateTurnkeyUserEmail.mockRejectedValue(new Error("turnkey down"));

    await expect(revertWalletEmailMove(MOVE)).resolves.toBeUndefined();
    expect(logSystemError).toHaveBeenCalledWith(
      "provider",
      "[Transfer ownership] Wallet email rollback failed",
      expect.any(Error),
      { organization_id: ORG }
    );
  });
});
