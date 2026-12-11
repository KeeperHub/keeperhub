// No "server-only": operator scripts reach this via lib/turnkey/ensure-solana-address.ts.
import { and, count, eq, getTableName, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { normalizeAddressForStorage } from "@/lib/address-utils";
import { db } from "@/lib/db";
import { isUniqueViolation } from "@/lib/db/errors";
import { type OrganizationWallet, organizationWallets } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { PRIMARY_WALLET_LABEL } from "./constants";
import type {
  PrimaryWalletInsert,
  PrimaryWalletInsertResult,
  WalletDb,
  WalletKeyHolderReassignment,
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

export async function countActiveWallets(client: WalletDb): Promise<number> {
  const rows = await client
    .select({ count: count() })
    .from(organizationWallets)
    .where(eq(organizationWallets.isActive, true));
  return Number(rows[0]?.count) || 0;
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
