// No "server-only": operator scripts reach this via lib/turnkey/ensure-solana-address.ts.
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableName,
  gte,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { normalizeAddressForStorage } from "@/lib/address-utils";
import { db } from "@/lib/db";
import { isUniqueViolation } from "@/lib/db/errors";
import {
  type OrganizationWallet,
  organizationWallets,
  safeWallets,
  type WalletCreationRequest,
  walletCreationRequests,
  workflowExecutions,
  workflows,
  workflowWallets,
} from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import {
  PRIMARY_WALLET_LABEL,
  REQUEST_START,
  WALLET_REQUEST_LIMITS,
} from "./constants";
import type {
  ActiveWalletCounts,
  NewCreationRequest,
  OrgWalletSummary,
  PrimaryWalletInsert,
  PrimaryWalletInsertResult,
  RenamedWalletRow,
  RequestStartResult,
  RunWallets,
  SecondaryWalletInsert,
  WalletDb,
  WalletKeyHolderReassignment,
  WorkflowWalletAssignment,
  WorkflowWalletSave,
  WorkflowWalletSetting,
} from "./types";

// The only app module that reads or writes organization_wallets (fixtures and
// scripts aside). tests/unit/org-wallets-engine-boundary.test.ts enforces it.

function activePrimaryOf(organizationId: string): SQL | undefined {
  return and(
    eq(organizationWallets.organizationId, organizationId),
    eq(organizationWallets.isActive, true),
    eq(organizationWallets.isPrimary, true)
  );
}

export async function findPrimaryWallet(
  organizationId: string
): Promise<OrganizationWallet | null> {
  const rows = await db
    .select()
    .from(organizationWallets)
    .where(activePrimaryOf(organizationId))
    .limit(1);
  return rows[0] ?? null;
}

export async function hasPrimaryWallet(
  organizationId: string
): Promise<boolean> {
  const rows = await db
    .select({ id: organizationWallets.id })
    .from(organizationWallets)
    .where(activePrimaryOf(organizationId))
    .limit(1);
  return rows.length > 0;
}

export async function findPrimaryWalletAddress(
  organizationId: string
): Promise<string | null> {
  const rows = await db
    .select({ walletAddress: organizationWallets.walletAddress })
    .from(organizationWallets)
    .where(activePrimaryOf(organizationId))
    .limit(1);
  return rows[0]?.walletAddress ?? null;
}

/**
 * `"table"."column"`: drizzle leaves single-table columns unqualified, which a
 * subquery would resolve to its own table. Not for columns of an aliased table.
 */
function qualified(column: PgColumn): SQL {
  return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

/** Correlated subquery: the primary wallet address of the org in `organizationIdColumn`. */
export function primaryWalletAddressFor(
  organizationIdColumn: PgColumn
): SQL<string | null> {
  return sql<string | null>`(
    select ${qualified(organizationWallets.walletAddress)}
    from ${organizationWallets}
    where ${qualified(organizationWallets.organizationId)} = ${qualified(organizationIdColumn)}
      and ${qualified(organizationWallets.isActive)} = true
      and ${qualified(organizationWallets.isPrimary)} = true
    limit 1
  )`;
}

/** Every EVM address the org has held, active or not. */
export async function listWalletAddressesEverHeld(
  organizationId: string
): Promise<string[]> {
  const rows = await db
    .select({ address: organizationWallets.walletAddress })
    .from(organizationWallets)
    .where(eq(organizationWallets.organizationId, organizationId));
  return rows.map((row) => row.address);
}

export async function anyActiveWalletExists(
  client: WalletDb
): Promise<boolean> {
  const rows = await client
    .select({ id: organizationWallets.id })
    .from(organizationWallets)
    .where(eq(organizationWallets.isActive, true))
    .limit(1);
  return rows.length > 0;
}

export async function countActiveWallets(
  client: WalletDb
): Promise<ActiveWalletCounts> {
  const rows = await client
    .select({ isPrimary: organizationWallets.isPrimary, count: count() })
    .from(organizationWallets)
    .where(eq(organizationWallets.isActive, true))
    .groupBy(organizationWallets.isPrimary);
  const countOf = (isPrimary: boolean): number =>
    Number(rows.find((row) => row.isPrimary === isPrimary)?.count) || 0;
  return { primary: countOf(true), added: countOf(false) };
}

/**
 * Stores the address lower-cased. Any unique clash while the org has an active
 * primary is a lost race (overlapping inserts can trip any index); else it throws.
 */
export async function insertPrimaryWallet(
  wallet: PrimaryWalletInsert
): Promise<PrimaryWalletInsertResult> {
  try {
    await db.insert(organizationWallets).values({
      ...wallet,
      walletAddress: normalizeAddressForStorage(wallet.walletAddress),
      userId: wallet.createdByUserId,
      label: PRIMARY_WALLET_LABEL,
      isPrimary: true,
    });
  } catch (error) {
    // Every unique index is per org today; a cross-org one (e.g. on the
    // address) must be excluded here, as its clash is not a lost race.
    if (
      isUniqueViolation(error) &&
      (await hasPrimaryWallet(wallet.organizationId))
    ) {
      return { inserted: false };
    }
    throw error;
  }
  return { inserted: true };
}

export async function setWalletSolanaAddress(
  walletId: string,
  solanaAddress: string
): Promise<void> {
  await db
    .update(organizationWallets)
    .set({ solanaAddress })
    .where(eq(organizationWallets.id, walletId));
}

/** Locks every wallet row of the org and makes `userId` their export-key holder. */
export async function reassignWalletKeyHolder(
  tx: Tx,
  organizationId: string,
  userId: string
): Promise<WalletKeyHolderReassignment> {
  const rows = await tx
    .select({ userId: organizationWallets.userId })
    .from(organizationWallets)
    .where(eq(organizationWallets.organizationId, organizationId))
    .for("update");
  if (rows.length === 0) {
    return { hadWallets: false, previousKeyHolderIds: [] };
  }
  await tx
    .update(organizationWallets)
    .set({ userId })
    .where(eq(organizationWallets.organizationId, organizationId));
  const previous = new Set<string>();
  for (const row of rows) {
    if (row.userId !== null) {
      previous.add(row.userId);
    }
  }
  return { hadWallets: true, previousKeyHolderIds: [...previous] };
}

/**
 * Gives the primary wallet rows the new owner's address. Added wallets keep
 * their own inbox, and so does the primary when an active added wallet already
 * uses the address. Call after reassignWalletKeyHolder, which locks the rows.
 */
export async function movePrimaryWalletEmail(
  tx: Tx,
  organizationId: string,
  email: string
): Promise<{ previousEmails: string[]; movedTo: string | null }> {
  const primaryOf = and(
    eq(organizationWallets.organizationId, organizationId),
    eq(organizationWallets.isPrimary, true)
  );
  const rows = await tx
    .select({ email: organizationWallets.email })
    .from(organizationWallets)
    .where(primaryOf);
  if (rows.length === 0) {
    return { previousEmails: [], movedTo: null };
  }
  const previousEmails = [...new Set(rows.map((row) => row.email))];
  if (await addedWalletUsesEmail(tx, organizationId, email)) {
    return { previousEmails, movedTo: null };
  }
  await tx.update(organizationWallets).set({ email }).where(primaryOf);
  return { previousEmails, movedTo: email };
}

/** The Turnkey sub-orgs of the org's primary wallet rows, one per row. */
export async function primaryWalletSubOrgIds(
  organizationId: string
): Promise<string[]> {
  const rows = await db
    .select({ subOrgId: organizationWallets.turnkeySubOrgId })
    .from(organizationWallets)
    .where(
      and(
        eq(organizationWallets.organizationId, organizationId),
        eq(organizationWallets.isPrimary, true),
        isNotNull(organizationWallets.turnkeySubOrgId)
      )
    );
  return rows
    .map((row) => row.subOrgId)
    .filter((id): id is string => Boolean(id));
}

/** An active added wallet of the org already uses this address. */
export async function addedWalletUsesEmail(
  executor: Tx | typeof db,
  organizationId: string,
  email: string
): Promise<boolean> {
  const [row] = await executor
    .select({ id: organizationWallets.id })
    .from(organizationWallets)
    .where(
      and(
        activeOf(organizationId),
        eq(organizationWallets.isPrimary, false),
        eq(organizationWallets.emailNormalized, normalizedEmail(email))
      )
    )
    .limit(1);
  return row !== undefined;
}

function activeOf(organizationId: string): SQL | undefined {
  return and(
    eq(organizationWallets.organizationId, organizationId),
    eq(organizationWallets.isActive, true)
  );
}

/** Same rule as the generated email_normalized column. */
function normalizedEmail(email: string): SQL<string> {
  return sql<string>`lower(regexp_replace(${email}, '\\+[^@]*@', '@'))`;
}

/** "al***@example.com": enough to tell inboxes apart. */
function maskWalletEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) {
    return "***";
  }
  return `${email.slice(0, Math.min(2, at))}***${email.slice(at)}`;
}

function toSummary(
  row: OrganizationWallet,
  withEmail = false
): OrgWalletSummary {
  return {
    id: row.id,
    label: row.label,
    address: row.walletAddress,
    isPrimary: row.isPrimary,
    emailMasked: maskWalletEmail(row.email),
    email: withEmail ? row.email : null,
    canSend: row.isPrimary,
    createdAt: row.createdAt,
  };
}

export async function countOrgActiveWallets(
  organizationId: string,
  client: WalletDb = db
): Promise<number> {
  const rows = await client
    .select({ count: count() })
    .from(organizationWallets)
    .where(activeOf(organizationId));
  return Number(rows[0]?.count) || 0;
}

/** Active EVM wallets, primary first, then oldest first; full emails for owners. */
export async function listOrgWallets(
  organizationId: string,
  withEmail = false
): Promise<OrgWalletSummary[]> {
  const rows = await db
    .select()
    .from(organizationWallets)
    .where(activeOf(organizationId))
    .orderBy(
      desc(organizationWallets.isPrimary),
      asc(organizationWallets.createdAt)
    );
  return rows.map((row) => toSummary(row, withEmail));
}

/** An active wallet of the org; another org's id reads as missing. */
export async function findOrgWallet(
  organizationId: string,
  walletId: string,
  client: WalletDb = db
): Promise<OrgWalletSummary | null> {
  const rows = await client
    .select()
    .from(organizationWallets)
    .where(and(activeOf(organizationId), eq(organizationWallets.id, walletId)))
    .limit(1);
  return rows[0] ? toSummary(rows[0]) : null;
}

/** Id of the active wallet with this label, compared without case. */
export async function findWalletByLabel(
  organizationId: string,
  label: string,
  client: WalletDb = db
): Promise<string | null> {
  const rows = await client
    .select({ id: organizationWallets.id })
    .from(organizationWallets)
    .where(
      and(
        activeOf(organizationId),
        sql`lower(${organizationWallets.label}) = lower(${label})`
      )
    )
    .limit(1);
  return rows[0]?.id ?? null;
}

export async function walletEmailInUse(
  organizationId: string,
  email: string,
  client: WalletDb = db
): Promise<boolean> {
  const rows = await client
    .select({ id: organizationWallets.id })
    .from(organizationWallets)
    .where(
      and(
        activeOf(organizationId),
        eq(organizationWallets.emailNormalized, normalizedEmail(email))
      )
    )
    .limit(1);
  return rows.length > 0;
}

/** Null when the wallet is not an active one of the org. */
export async function renameOrgWallet(
  tx: Tx,
  organizationId: string,
  walletId: string,
  label: string
): Promise<RenamedWalletRow | null> {
  const [row] = await tx
    .select({ label: organizationWallets.label })
    .from(organizationWallets)
    .where(and(activeOf(organizationId), eq(organizationWallets.id, walletId)))
    .for("update");
  if (!row) {
    return null;
  }
  await tx
    .update(organizationWallets)
    .set({ label })
    .where(eq(organizationWallets.id, walletId));
  return { previous: row.label };
}

/**
 * Serializes wallet creation and renames per org for the rest of the
 * transaction, without locking the organization row other writers need.
 */
export async function lockOrgWalletCreation(
  tx: Tx,
  organizationId: string
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`org-wallet-create:${organizationId}`}))`
  );
}

export async function insertSecondaryWallet(
  tx: Tx,
  wallet: SecondaryWalletInsert
): Promise<OrgWalletSummary> {
  const [row] = await tx
    .insert(organizationWallets)
    .values({
      ...wallet,
      walletAddress: normalizeAddressForStorage(wallet.walletAddress),
      userId: wallet.createdByUserId,
      isPrimary: false,
    })
    .returning();
  return toSummary(row);
}

// Wallet creation requests (wallet_creation_requests).

/**
 * Under the org's creation lock: refuses while an open request's sub-org may
 * still appear, or once the org started maxPerWindow requests since `since`;
 * else cancels its open request and saves this one.
 */
export async function replaceCreationRequest(
  request: NewCreationRequest,
  since: Date,
  maxPerWindow: number
): Promise<RequestStartResult> {
  return await db.transaction(async (tx): Promise<RequestStartResult> => {
    await lockOrgWalletCreation(tx, request.organizationId);
    const openRequest = and(
      eq(walletCreationRequests.organizationId, request.organizationId),
      isNull(walletCreationRequests.consumedAt),
      isNull(walletCreationRequests.cancelledAt)
    );
    const [late] = await tx
      .select({ id: walletCreationRequests.id })
      .from(walletCreationRequests)
      .where(
        and(
          openRequest,
          gte(
            walletCreationRequests.turnkeyUnansweredAt,
            new Date(Date.now() - WALLET_REQUEST_LIMITS.CREATE_PENDING_MS)
          )
        )
      )
      .limit(1);
    if (late) {
      return { outcome: REQUEST_START.PENDING };
    }
    const [recent] = await tx
      .select({ count: count() })
      .from(walletCreationRequests)
      .where(
        and(
          eq(walletCreationRequests.organizationId, request.organizationId),
          gte(walletCreationRequests.createdAt, since)
        )
      );
    if ((Number(recent?.count) || 0) >= maxPerWindow) {
      return { outcome: REQUEST_START.LIMIT };
    }
    const cancelled = await tx
      .update(walletCreationRequests)
      .set({ cancelledAt: new Date() })
      .where(openRequest)
      .returning({
        id: walletCreationRequests.id,
        turnkeyUnansweredAt: walletCreationRequests.turnkeyUnansweredAt,
      });
    await tx.insert(walletCreationRequests).values(request);
    return {
      outcome: REQUEST_START.STARTED,
      // Turnkey gave them no clear answer; a sub-org may exist with no wallet row.
      abandonedAfterFailure: cancelled
        .filter((row) => row.turnkeyUnansweredAt !== null)
        .map((row) => row.id),
    };
  });
}

/** A request of this org and owner in any state; null when there is none. */
export async function findCreationRequest(
  organizationId: string,
  ownerUserId: string,
  requestId: string
): Promise<WalletCreationRequest | null> {
  const rows = await db
    .select()
    .from(walletCreationRequests)
    .where(
      and(
        eq(walletCreationRequests.id, requestId),
        eq(walletCreationRequests.organizationId, organizationId),
        eq(walletCreationRequests.ownerUserId, ownerUserId)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

function pendingRequest(requestId: string): SQL | undefined {
  return and(
    eq(walletCreationRequests.id, requestId),
    isNull(walletCreationRequests.consumedAt),
    isNull(walletCreationRequests.cancelledAt)
  );
}

/** Takes one code try; false when none is left or the request is no longer pending. */
export async function takeCodeTry(
  requestId: string,
  maxTries: number
): Promise<boolean> {
  const rows = await db
    .update(walletCreationRequests)
    .set({ attempts: sql`${walletCreationRequests.attempts} + 1` })
    .where(
      and(
        pendingRequest(requestId),
        sql`${walletCreationRequests.attempts} < ${maxTries}`
      )
    )
    .returning({ id: walletCreationRequests.id });
  return rows.length > 0;
}

/** Notes, in the creation transaction, that Turnkey gave no clear answer. */
export async function markTurnkeyUnanswered(
  tx: Tx,
  requestId: string
): Promise<void> {
  await tx
    .update(walletCreationRequests)
    .set({ turnkeyUnansweredAt: new Date() })
    .where(eq(walletCreationRequests.id, requestId));
}

/** Gives a try back after a right code, so only wrong codes count. */
export async function giveBackCodeTry(requestId: string): Promise<void> {
  await db
    .update(walletCreationRequests)
    .set({
      attempts: sql`greatest(${walletCreationRequests.attempts} - 1, 0)`,
    })
    .where(pendingRequest(requestId));
}

/** Takes a resend before the email goes out; the resends used, or null when none is left. */
export async function claimResend(
  requestId: string,
  maxResends: number
): Promise<number | null> {
  const rows = await db
    .update(walletCreationRequests)
    .set({ resends: sql`${walletCreationRequests.resends} + 1` })
    .where(
      and(
        pendingRequest(requestId),
        sql`${walletCreationRequests.resends} < ${maxResends}`
      )
    )
    .returning({ resends: walletCreationRequests.resends });
  return rows[0]?.resends ?? null;
}

/** Gives a resend back when its email did not go out. */
export async function releaseResend(requestId: string): Promise<void> {
  await db
    .update(walletCreationRequests)
    .set({ resends: sql`${walletCreationRequests.resends} - 1` })
    .where(
      and(pendingRequest(requestId), sql`${walletCreationRequests.resends} > 0`)
    );
}

/** Stores a sent code with fresh tries; false once the request closed. */
export async function storeResentCode(
  requestId: string,
  emailCodeHash: string,
  codeExpiresAt: Date
): Promise<boolean> {
  const rows = await db
    .update(walletCreationRequests)
    .set({ emailCodeHash, codeExpiresAt, attempts: 0 })
    .where(pendingRequest(requestId))
    .returning({ id: walletCreationRequests.id });
  return rows.length > 0;
}

/** Locks the request for the creation transaction; null once used or cancelled. */
export async function lockPendingCreationRequest(
  tx: Tx,
  requestId: string
): Promise<WalletCreationRequest | null> {
  const rows = await tx
    .select()
    .from(walletCreationRequests)
    .where(pendingRequest(requestId))
    .for("update");
  return rows[0] ?? null;
}

export async function markCreationRequestUsed(
  tx: Tx,
  requestId: string,
  walletId: string
): Promise<void> {
  await tx
    .update(walletCreationRequests)
    .set({ consumedAt: new Date(), walletId })
    .where(eq(walletCreationRequests.id, requestId));
}

/** An active wallet row of the org, keys included, for signing. */
export async function findActiveWalletRow(
  organizationId: string,
  walletId: string
): Promise<OrganizationWallet | null> {
  const rows = await db
    .select()
    .from(organizationWallets)
    .where(and(activeOf(organizationId), eq(organizationWallets.id, walletId)))
    .limit(1);
  return rows[0] ?? null;
}

/** The setting saved under this org; null means the primary and no fallback.
 * One saved before the workflow moved org reads as unset. */
export async function findWorkflowWalletSetting(
  workflowId: string,
  organizationId: string,
  client: WalletDb = db
): Promise<WorkflowWalletSetting | null> {
  const rows = await client
    .select({
      walletId: workflowWallets.walletId,
      fallbackWalletId: workflowWallets.fallbackWalletId,
    })
    .from(workflowWallets)
    .where(
      and(
        eq(workflowWallets.workflowId, workflowId),
        eq(workflowWallets.organizationId, organizationId)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/** Each workflow's wallet and fallback, an unset one read as the primary and
 * no fallback. Empty when the org has no primary yet. */
export async function workflowWalletsOf(
  organizationId: string,
  workflowIds: string[]
): Promise<Map<string, WorkflowWalletSetting>> {
  const found = new Map<string, WorkflowWalletSetting>();
  if (workflowIds.length === 0) {
    return found;
  }
  const [primary, rows] = await Promise.all([
    findPrimaryWallet(organizationId),
    db
      .select({
        workflowId: workflowWallets.workflowId,
        walletId: workflowWallets.walletId,
        fallbackWalletId: workflowWallets.fallbackWalletId,
      })
      .from(workflowWallets)
      .where(
        and(
          eq(workflowWallets.organizationId, organizationId),
          inArray(workflowWallets.workflowId, workflowIds)
        )
      ),
  ]);
  if (!primary) {
    return found;
  }
  for (const workflowId of workflowIds) {
    found.set(workflowId, { walletId: primary.id, fallbackWalletId: null });
  }
  for (const { workflowId, ...setting } of rows) {
    found.set(workflowId, setting);
  }
  return found;
}

/** The primary with no fallback is stored as no row, like a new workflow. */
export async function saveWorkflowWalletSetting(
  input: WorkflowWalletSave
): Promise<void> {
  const isDefault =
    input.walletId === input.primaryWalletId && input.fallbackWalletId === null;
  if (isDefault) {
    await db
      .delete(workflowWallets)
      .where(eq(workflowWallets.workflowId, input.workflowId));
    return;
  }
  // The org is set on update too, replacing a row left from another org.
  const values = {
    organizationId: input.organizationId,
    walletId: input.walletId,
    fallbackWalletId: input.fallbackWalletId,
    setByUserId: input.setByUserId,
    setAt: new Date(),
  };
  await db
    .insert(workflowWallets)
    .values({ workflowId: input.workflowId, ...values })
    .onConflictDoUpdate({ target: workflowWallets.workflowId, set: values });
}

/** Active wallets of the org by id, for checking a setting's two wallets. */
export async function findActiveWalletsById(
  organizationId: string,
  walletIds: string[]
): Promise<OrganizationWallet[]> {
  if (walletIds.length === 0) {
    return [];
  }
  return await db
    .select()
    .from(organizationWallets)
    .where(
      and(activeOf(organizationId), inArray(organizationWallets.id, walletIds))
    );
}

function toRunWallets(row: {
  walletId: string | null;
  walletAddress: string | null;
  fallbackWalletId: string | null;
  fallbackWalletAddress: string | null;
  walletFallbackChainIds: number[] | null;
}): RunWallets | null {
  if (row.walletId === null || row.walletAddress === null) {
    return null;
  }
  return {
    walletId: row.walletId,
    walletAddress: row.walletAddress,
    fallbackWalletId: row.fallbackWalletId,
    fallbackWalletAddress: row.fallbackWalletAddress,
    fallbackChainIds: row.walletFallbackChainIds ?? [],
  };
}

// Built on use, not at load: tests that mock the schema load this module too.
function runWalletColumns() {
  return {
    walletId: workflowExecutions.walletId,
    walletAddress: workflowExecutions.walletAddress,
    fallbackWalletId: workflowExecutions.fallbackWalletId,
    fallbackWalletAddress: workflowExecutions.fallbackWalletAddress,
    walletFallbackChainIds: workflowExecutions.walletFallbackChainIds,
  };
}

/** The run's wallets as already fixed; null before its first signing step. */
export async function findRunWallets(
  executionId: string
): Promise<RunWallets | null> {
  const rows = await db
    .select(runWalletColumns())
    .from(workflowExecutions)
    .where(eq(workflowExecutions.id, executionId))
    .limit(1);
  return rows[0] ? toRunWallets(rows[0]) : null;
}

/**
 * Fixes the run's wallets once. Two steps racing both write the same choice
 * or lose to the first; the stored row is read back either way.
 */
export async function fixRunWallets(
  executionId: string,
  chosen: RunWallets
): Promise<RunWallets | null> {
  await db
    .update(workflowExecutions)
    .set({
      walletId: chosen.walletId,
      walletAddress: chosen.walletAddress,
      fallbackWalletId: chosen.fallbackWalletId,
      fallbackWalletAddress: chosen.fallbackWalletAddress,
    })
    .where(
      and(
        eq(workflowExecutions.id, executionId),
        isNull(workflowExecutions.walletId)
      )
    );
  return await findRunWallets(executionId);
}

/** Records that the run moved to its fallback on this chain. */
export async function addRunFallbackChain(
  executionId: string,
  chainId: number
): Promise<void> {
  const chains = sql`coalesce(${workflowExecutions.walletFallbackChainIds}, '{}'::integer[])`;
  await db
    .update(workflowExecutions)
    .set({
      walletFallbackChainIds: sql`array_append(${chains}, ${chainId}::integer)`,
    })
    .where(
      and(
        eq(workflowExecutions.id, executionId),
        sql`not (${chainId}::integer = any(${chains}))`
      )
    );
}

type LastRunJson = {
  walletId: string | null;
  fallbackChainIds: number[] | null;
};

// Only the latest runs are looked at, so a workflow that never signs costs a
// short index scan instead of its whole history.
const LAST_RUN_LOOKBACK = 20;

/** Every live workflow of the org with its wallet, fallback and last signing run. */
export async function listWorkflowWalletAssignments(
  organizationId: string,
  primaryWalletId: string
): Promise<WorkflowWalletAssignment[]> {
  const lastRun = sql<LastRunJson | null>`(
    select json_build_object('walletId', r.wallet_id, 'fallbackChainIds', r.wallet_fallback_chain_ids)
    from (
      select e.wallet_id, e.wallet_fallback_chain_ids, e.started_at
      from ${workflowExecutions} e
      where e.workflow_id = ${qualified(workflows.id)}
        and e.deleted_at is null
      order by e.started_at desc
      limit ${LAST_RUN_LOOKBACK}
    ) r
    where r.wallet_id is not null
    order by r.started_at desc
    limit 1
  )`;
  // The trigger node's type, as the editor saves it.
  const triggerType = sql<string | null>`(
    select n->'data'->'config'->>'triggerType'
    from jsonb_array_elements(${qualified(workflows.nodes)}) n
    where n->>'type' = 'trigger'
    limit 1
  )`;
  const rows = await db
    .select({
      workflowId: workflows.id,
      name: workflows.name,
      projectId: workflows.projectId,
      enabled: workflows.enabled,
      deactivatedAt: workflows.deactivatedAt,
      triggerType,
      walletId: workflowWallets.walletId,
      fallbackWalletId: workflowWallets.fallbackWalletId,
      lastRun,
    })
    .from(workflows)
    // A setting saved under another org (a moved workflow) reads as unset.
    .leftJoin(
      workflowWallets,
      and(
        eq(workflowWallets.workflowId, workflows.id),
        eq(workflowWallets.organizationId, organizationId)
      )
    )
    .where(
      and(
        eq(workflows.organizationId, organizationId),
        isNull(workflows.deletedAt)
      )
    )
    .orderBy(asc(workflows.name));
  return rows.map((row) => ({
    workflowId: row.workflowId,
    name: row.name,
    projectId: row.projectId,
    enabled: row.enabled,
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
    triggerType: row.triggerType ?? null,
    walletId: row.walletId ?? primaryWalletId,
    fallbackWalletId: row.fallbackWalletId ?? null,
    lastRunWalletId: row.lastRun?.walletId ?? null,
    lastRunUsedFallback: (row.lastRun?.fallbackChainIds ?? []).length > 0,
    lastRunFallbackChainIds: row.lastRun?.fallbackChainIds ?? [],
  }));
}

/** Whether the org sends default writes from a Safe on some chain (Sender on). */
export async function hasSenderSafe(organizationId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: safeWallets.id })
    .from(safeWallets)
    .where(
      and(
        eq(safeWallets.organizationId, organizationId),
        eq(safeWallets.status, "deployed"),
        eq(safeWallets.isSigningActive, true)
      )
    )
    .limit(1);
  return row !== undefined;
}
