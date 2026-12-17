import "server-only";

import { randomBytes } from "node:crypto";
import { and, eq, gt, lte } from "drizzle-orm";
import { hashSessionToken } from "@/lib/auth-session-token-hash";
import { db } from "@/lib/db";
import {
  member,
  organization,
  ownershipTransferRequest,
  users,
} from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import {
  lockTransferRows,
  precheckTransfer,
  type TransferOwnershipError,
  type TransferOwnershipResult,
  transferOwnership,
} from "@/lib/org/transfer-ownership";
import { DAY_MS, MINUTE_MS } from "@/lib/utils/duration";
import { generateId } from "@/lib/utils/id";

/** How long the admin has to accept. */
export const REQUEST_TTL_MS = 7 * DAY_MS;
/** Shortest gap between two emails for the same request. */
export const RESEND_GAP_MS = MINUTE_MS;

const newToken = (): string => randomBytes(32).toString("base64url");

type PendingTransfer = {
  id: string;
  toMemberId: string;
  toUserId: string;
  toName: string | null;
  toEmail: string | null;
  fromUserId: string;
  expiresAt: Date;
};

/**
 * The organization's open request, if it still can go through: unexpired,
 * the requester still the owner and the admin still an active admin. A request
 * that can no longer go through is deleted, so the role change or removal that
 * broke it also cancels it.
 */
export async function openRequest(
  organizationId: string
): Promise<PendingTransfer | null> {
  const [row] = await db
    .select({
      id: ownershipTransferRequest.id,
      toMemberId: ownershipTransferRequest.toMemberId,
      fromUserId: ownershipTransferRequest.fromUserId,
      expiresAt: ownershipTransferRequest.expiresAt,
      toUserId: users.id,
      toName: users.name,
      toEmail: users.email,
    })
    .from(ownershipTransferRequest)
    .innerJoin(member, eq(member.id, ownershipTransferRequest.toMemberId))
    .innerJoin(users, eq(users.id, member.userId))
    .where(eq(ownershipTransferRequest.organizationId, organizationId))
    .limit(1);
  if (!row) {
    return null;
  }
  const blocked =
    row.expiresAt.getTime() <= Date.now() ||
    (await precheckTransfer(db, {
      organizationId,
      ownerUserId: row.fromUserId,
      newOwnerMemberId: row.toMemberId,
    })) !== null;
  if (blocked) {
    await db
      .delete(ownershipTransferRequest)
      .where(eq(ownershipTransferRequest.id, row.id));
    return null;
  }
  return {
    id: row.id,
    toMemberId: row.toMemberId,
    toUserId: row.toUserId,
    toName: row.toName,
    toEmail: row.toEmail,
    fromUserId: row.fromUserId,
    expiresAt: row.expiresAt,
  };
}

/** Saves the request, replacing any earlier one, and returns its link token. */
export async function saveRequest(params: {
  organizationId: string;
  fromUserId: string;
  toMemberId: string;
}): Promise<{ id: string; token: string; expiresAt: Date }> {
  const token = newToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + REQUEST_TTL_MS);
  // A fresh id too: a link to the replaced request cannot accept this one.
  const values = {
    id: generateId(),
    fromUserId: params.fromUserId,
    toMemberId: params.toMemberId,
    tokenHash: hashSessionToken(token),
    expiresAt,
    sentAt: now,
    createdAt: now,
  };
  await db
    .insert(ownershipTransferRequest)
    .values({ organizationId: params.organizationId, ...values })
    .onConflictDoUpdate({
      target: ownershipTransferRequest.organizationId,
      set: values,
    });
  return { id: values.id, token, expiresAt };
}

type Renewed = {
  token: string;
  request: PendingTransfer;
  /** Puts the earlier link back, e.g. when the new email did not go out; false when the request changed meanwhile. */
  undo: () => Promise<boolean>;
};

/**
 * A new link for the open request (the old one stops working); the expiry
 * stays. Null when there is none, or "too_soon" right after the last email.
 */
export async function renewToken(
  organizationId: string
): Promise<Renewed | "too_soon" | null> {
  // No new link for a request that can no longer go through.
  const open = await openRequest(organizationId);
  if (!open) {
    return null;
  }
  const token = newToken();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const [before] = await db
    .select({
      tokenHash: ownershipTransferRequest.tokenHash,
      sentAt: ownershipTransferRequest.sentAt,
    })
    .from(ownershipTransferRequest)
    .where(eq(ownershipTransferRequest.id, open.id));
  // By id: a request that replaced this one meanwhile is left alone.
  const renewed = before
    ? await db
        .update(ownershipTransferRequest)
        .set({ tokenHash, sentAt: now })
        .where(
          and(
            eq(ownershipTransferRequest.id, open.id),
            eq(ownershipTransferRequest.tokenHash, before.tokenHash),
            gt(ownershipTransferRequest.expiresAt, now),
            lte(
              ownershipTransferRequest.sentAt,
              new Date(now.getTime() - RESEND_GAP_MS)
            )
          )
        )
        .returning({ id: ownershipTransferRequest.id })
    : [];
  if (before && renewed.length > 0) {
    const undo = async (): Promise<boolean> => {
      const restored = await db
        .update(ownershipTransferRequest)
        .set(before)
        .where(
          and(
            eq(ownershipTransferRequest.id, open.id),
            eq(ownershipTransferRequest.tokenHash, tokenHash)
          )
        )
        .returning({ id: ownershipTransferRequest.id });
      return restored.length > 0;
    };
    return { token, request: open, undo };
  }
  return (await openRequest(organizationId)) ? "too_soon" : null;
}

/** Deletes the organization's request; true when there was one. */
export async function cancelRequest(organizationId: string): Promise<boolean> {
  const removed = await db
    .delete(ownershipTransferRequest)
    .where(eq(ownershipTransferRequest.organizationId, organizationId))
    .returning({ id: ownershipTransferRequest.id });
  return removed.length > 0;
}

export type RequestView = {
  id: string;
  organizationId: string;
  organizationName: string;
  fromUserId: string;
  fromName: string | null;
  fromEmail: string | null;
  toMemberId: string;
  toUserId: string;
  expiresAt: Date;
};

/** The request a link points at, unexpired; null when none. */
export async function requestByToken(
  token: string
): Promise<RequestView | null> {
  if (token === "") {
    return null;
  }
  const [row] = await db
    .select({
      id: ownershipTransferRequest.id,
      organizationId: ownershipTransferRequest.organizationId,
      organizationName: organization.name,
      fromUserId: ownershipTransferRequest.fromUserId,
      fromName: users.name,
      fromEmail: users.email,
      toMemberId: ownershipTransferRequest.toMemberId,
      toUserId: member.userId,
      expiresAt: ownershipTransferRequest.expiresAt,
    })
    .from(ownershipTransferRequest)
    .innerJoin(
      organization,
      eq(organization.id, ownershipTransferRequest.organizationId)
    )
    .innerJoin(users, eq(users.id, ownershipTransferRequest.fromUserId))
    .innerJoin(member, eq(member.id, ownershipTransferRequest.toMemberId))
    .where(
      and(
        eq(ownershipTransferRequest.tokenHash, hashSessionToken(token)),
        gt(ownershipTransferRequest.expiresAt, new Date())
      )
    )
    .limit(1);
  return row ?? null;
}

type AcceptError = TransferOwnershipError | "REQUEST_GONE";

/**
 * Runs the transfer the request asked for, under lock, and closes the request.
 * The requester must still be the owner and the admin still an active admin.
 */
export async function acceptRequest(
  tx: Tx,
  params: { requestId: string; token: string; userId: string }
): Promise<
  | Extract<TransferOwnershipResult, { success: true }>
  | { success: false; error: AcceptError }
> {
  const requestRow = () =>
    tx
      .select({
        organizationId: ownershipTransferRequest.organizationId,
        fromUserId: ownershipTransferRequest.fromUserId,
        toMemberId: ownershipTransferRequest.toMemberId,
        toUserId: member.userId,
        expiresAt: ownershipTransferRequest.expiresAt,
      })
      .from(ownershipTransferRequest)
      .innerJoin(member, eq(member.id, ownershipTransferRequest.toMemberId))
      // The link too: a Resend meanwhile retires it.
      .where(
        and(
          eq(ownershipTransferRequest.id, params.requestId),
          eq(ownershipTransferRequest.tokenHash, hashSessionToken(params.token))
        )
      );
  const [seen] = await requestRow();
  // Refused before taking any lock; checked again under lock below.
  if (
    !seen ||
    seen.expiresAt.getTime() <= Date.now() ||
    seen.toUserId !== params.userId
  ) {
    return { success: false, error: "REQUEST_GONE" };
  }
  // Member rows before the request row, the order a member removal takes
  // (member, then the request through its cascade), so the two cannot deadlock.
  await lockTransferRows(tx, {
    organizationId: seen.organizationId,
    ownerUserId: seen.fromUserId,
    newOwnerMemberId: seen.toMemberId,
  });
  const [row] = await requestRow().for("update", {
    of: ownershipTransferRequest,
  });
  // Only the asked admin may accept; the route checks this first too.
  if (
    !row ||
    row.fromUserId !== seen.fromUserId ||
    row.toMemberId !== seen.toMemberId ||
    row.expiresAt.getTime() <= Date.now() ||
    row.toUserId !== params.userId
  ) {
    return { success: false, error: "REQUEST_GONE" };
  }
  // Takes the same row locks again; this transaction already holds them.
  const result = await transferOwnership(tx, {
    organizationId: row.organizationId,
    ownerUserId: row.fromUserId,
    newOwnerMemberId: row.toMemberId,
  });
  await tx
    .delete(ownershipTransferRequest)
    .where(eq(ownershipTransferRequest.id, params.requestId));
  return result;
}

/** Closes one request (declined, or its email failed); true when it was open. */
export async function closeRequest(requestId: string): Promise<boolean> {
  const removed = await db
    .delete(ownershipTransferRequest)
    .where(eq(ownershipTransferRequest.id, requestId))
    .returning({ id: ownershipTransferRequest.id });
  return removed.length > 0;
}
