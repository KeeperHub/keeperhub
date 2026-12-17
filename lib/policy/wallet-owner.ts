import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizationWallets } from "@/lib/db/schema";

/**
 * The organization that holds a wallet address, if KeeperHub holds it at all.
 *
 * Asked at the signing check so a request made in one organization cannot spend
 * from a wallet another organization owns. The sender is matched case
 * insensitively because an address reaches this from several places, some
 * checksummed and some not, and a case difference is not a different account.
 *
 * A null answer means no organization here holds that address. That is not the
 * same as "allowed": it is an account KeeperHub cannot sign for, and the caller
 * decides what to make of it.
 */
export async function organizationOwningWallet(
  address: string
): Promise<string | null> {
  const trimmed = address.trim();
  if (trimmed === "") {
    return null;
  }

  const rows = await db
    .select({ organizationId: organizationWallets.organizationId })
    .from(organizationWallets)
    .where(
      eq(
        sql`lower(${organizationWallets.walletAddress})`,
        trimmed.toLowerCase()
      )
    )
    .limit(2);

  // A wallet row with no organization belongs to nobody, so it names no owner.
  const owners = rows
    .map((row) => row.organizationId)
    .filter((id): id is string => Boolean(id));

  if (owners.length === 0) {
    return null;
  }
  // The same address recorded under two organizations is a data fault, not a
  // question with an answer. Naming one of them would let the check pass for
  // whichever row came back first.
  if (owners.length > 1 && owners[0] !== owners[1]) {
    return null;
  }
  return owners[0];
}
