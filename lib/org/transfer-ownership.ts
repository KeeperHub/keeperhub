import "server-only";

import { and, asc, eq, or } from "drizzle-orm";
import type { db } from "@/lib/db";
import {
  integrations,
  member,
  organizationWallets,
  users,
} from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { deliverableAddress } from "@/lib/notifications/deliverable-address";
import { ORG_ROLES } from "@/lib/organization/role-label";

export type TransferOwnershipError =
  | "NOT_MEMBER"
  | "NOT_OWNER"
  | "TARGET_IS_SELF"
  | "TARGET_NOT_FOUND"
  | "TARGET_NOT_ADMIN"
  | "TARGET_DEACTIVATED";

export type TransferOwnershipResult =
  | {
      success: true;
      previousOwnerMemberId: string;
      newOwnerMemberId: string;
      newOwnerUserId: string;
      /** Every org wallet row's creator before the move; empty without a wallet. */
      previousWalletCreatorIds: string[];
      /** Every org wallet row's email before the move; empty without a wallet. */
      previousWalletEmails: string[];
      /** The email the wallet rows now carry; null when it did not change. */
      walletEmail: string | null;
    }
  | { success: false; error: TransferOwnershipError };

type Params = {
  organizationId: string;
  ownerUserId: string;
  newOwnerMemberId: string;
};

type Row = {
  id: string;
  userId: string;
  role: string;
  deactivatedAt: Date | null;
  email: string | null;
  emailVerified: boolean | null;
  stepUpEmail: string | null;
  name: string | null;
};

type Checked =
  | { ok: true; caller: Row; target: Row }
  | { ok: false; error: TransferOwnershipError };

function rowsQuery(executor: Tx | typeof db, params: Params) {
  return executor
    .select({
      id: member.id,
      userId: member.userId,
      role: member.role,
      deactivatedAt: users.deactivatedAt,
      email: users.email,
      emailVerified: users.emailVerified,
      stepUpEmail: users.stepUpEmail,
      name: users.name,
    })
    .from(member)
    .innerJoin(users, eq(users.id, member.userId))
    .where(
      and(
        eq(member.organizationId, params.organizationId),
        or(
          eq(member.userId, params.ownerUserId),
          eq(member.id, params.newOwnerMemberId)
        )
      )
    )
    .orderBy(asc(member.id));
}

function check(rows: Row[], params: Params): Checked {
  const caller = rows.find((row) => row.userId === params.ownerUserId);
  if (!caller) {
    return { ok: false, error: "NOT_MEMBER" };
  }
  // A deactivated owner can neither send nor still stand behind a request.
  if (caller.role !== ORG_ROLES.owner || caller.deactivatedAt !== null) {
    return { ok: false, error: "NOT_OWNER" };
  }
  if (caller.id === params.newOwnerMemberId) {
    return { ok: false, error: "TARGET_IS_SELF" };
  }
  const target = rows.find((row) => row.id === params.newOwnerMemberId);
  if (!target) {
    return { ok: false, error: "TARGET_NOT_FOUND" };
  }
  if (target.role !== ORG_ROLES.admin) {
    return { ok: false, error: "TARGET_NOT_ADMIN" };
  }
  if (target.deactivatedAt !== null) {
    return { ok: false, error: "TARGET_DEACTIVATED" };
  }
  return { ok: true, caller, target };
}

/** The owner's and the target's member and user rows, locked in id order. */
export function lockTransferRows(tx: Tx, params: Params): Promise<Row[]> {
  return rowsQuery(tx, params).for("no key update", { of: [member, users] });
}

/**
 * Unlocked look ahead, so a transfer that cannot happen is refused before the
 * owner is asked for codes. transferOwnership checks again under lock.
 */
export async function precheckTransfer(
  executor: typeof db,
  params: Params
): Promise<TransferOwnershipError | null> {
  const result = check(await rowsQuery(executor, params), params);
  return result.ok ? null : result.error;
}

/**
 * Hand an organization from its owner to one of its admins: the owner becomes
 * an admin and the admin the owner. The org wallet's creator link (which gates
 * key export), its email and its web3 connection move with it. Member and user
 * rows are locked first, so a member removed, re-roled or deactivated
 * meanwhile is seen. The owner is demoted before the admin is promoted: one
 * owner row per organization.
 */
export async function transferOwnership(
  tx: Tx,
  params: Params
): Promise<TransferOwnershipResult> {
  // Locked in id order, so two transfers in one organization cannot deadlock.
  // NO KEY UPDATE still serialises role and deactivation writes, but lets
  // sessions and API keys referencing these users be inserted meanwhile.
  const rows = await lockTransferRows(tx, params);
  const checked = check(rows, params);
  if (!checked.ok) {
    return { success: false, error: checked.error };
  }
  const { caller, target } = checked;

  await tx
    .update(member)
    .set({ role: ORG_ROLES.admin })
    .where(eq(member.id, caller.id));
  await tx
    .update(member)
    .set({ role: ORG_ROLES.owner })
    .where(eq(member.id, target.id));

  const wallets = await tx
    .select({
      userId: organizationWallets.userId,
      email: organizationWallets.email,
    })
    .from(organizationWallets)
    .where(eq(organizationWallets.organizationId, params.organizationId))
    .for("update");
  // The wallet email follows the owner; kept when the new owner has no
  // address to show.
  const walletEmail = wallets.length > 0 ? deliverableAddress(target) : null;
  if (wallets.length > 0) {
    await tx
      .update(organizationWallets)
      .set({
        userId: target.userId,
        ...(walletEmail ? { email: walletEmail } : {}),
      })
      .where(eq(organizationWallets.organizationId, params.organizationId));
    // The wallet's web3 connection too: a deactivated creator freezes it.
    await tx
      .update(integrations)
      .set({ createdBy: target.userId })
      .where(
        and(
          eq(integrations.organizationId, params.organizationId),
          eq(integrations.type, "web3")
        )
      );
  }

  return {
    success: true,
    previousOwnerMemberId: caller.id,
    newOwnerMemberId: target.id,
    newOwnerUserId: target.userId,
    previousWalletCreatorIds: [...new Set(wallets.map((row) => row.userId))],
    previousWalletEmails: [...new Set(wallets.map((row) => row.email))],
    walletEmail,
  };
}
