import "server-only";
import { sql } from "drizzle-orm";
import { union } from "drizzle-orm/pg-core";
import { db } from "@/lib/db";
import { organizationWallets, safeWallets } from "@/lib/db/schema";

/**
 * Who holds an address, as far as KeeperHub records go.
 *
 * `none` means no organization here holds it, which is not the same as allowed:
 * it is an account KeeperHub cannot sign for, and the caller decides what to
 * make of that. `ambiguous` means more than one organization claims it, which
 * is a data fault rather than a question with an answer.
 */
export type WalletOwnership =
  | { kind: "none" }
  | { kind: "organization"; organizationId: string }
  | { kind: "ambiguous" };

/**
 * The organization that holds a spending account.
 *
 * Asked at the signing check so a request made in one organization cannot spend
 * from an account another organization owns. Every place an organization's
 * funds can sit is consulted, not only the Turnkey key: a Safe is what actually
 * holds the balance, so an address that resolved to nothing here would have let
 * a Safe be named as the sender and attributed to nobody.
 *
 * EVM addresses are compared case insensitively, because an address reaches
 * this from several places, some checksummed and some not. A Solana address is
 * compared exactly, because base58 carries meaning in its case and lowering it
 * would both miss the real owner and match an account that is not it.
 *
 * Distinct owners rather than the first two rows, because one organization can
 * hold several rows for one address once a wallet has been replaced. Reading
 * two raw rows could return that organization twice and never see a third row
 * where another one claims it, which made the ambiguity check depend on the
 * order the database happened to return.
 */
export async function walletOwnership(
  address: string
): Promise<WalletOwnership> {
  const trimmed = address.trim();
  if (trimmed === "") {
    return { kind: "none" };
  }
  const lowered = trimmed.toLowerCase();

  const rows = await union(
    db
      .select({ organizationId: organizationWallets.organizationId })
      .from(organizationWallets)
      .where(
        sql`lower(${organizationWallets.walletAddress}) = ${lowered} and ${organizationWallets.organizationId} is not null`
      ),
    db
      .select({ organizationId: organizationWallets.organizationId })
      .from(organizationWallets)
      .where(
        sql`${organizationWallets.solanaAddress} = ${trimmed} and ${organizationWallets.organizationId} is not null`
      ),
    db
      .select({ organizationId: safeWallets.organizationId })
      .from(safeWallets)
      .where(sql`lower(${safeWallets.safeAddress}) = ${lowered}`)
  ).limit(2);

  const owners = rows
    .map((row) => row.organizationId)
    .filter((id): id is string => Boolean(id));

  if (owners.length === 0) {
    return { kind: "none" };
  }
  if (owners.length > 1) {
    return { kind: "ambiguous" };
  }
  return { kind: "organization", organizationId: owners[0] as string };
}
