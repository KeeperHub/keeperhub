import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizationWallets } from "@/lib/db/schema";

/**
 * Who holds a wallet address, as far as KeeperHub records go.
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
 * The organization that holds a wallet address.
 *
 * Asked at the signing check so a request made in one organization cannot spend
 * from a wallet another organization owns. The address is matched case
 * insensitively because it reaches this from several places, some checksummed
 * and some not, and a case difference is not a different account.
 *
 * Distinct owners rather than the first two rows, because an address can have
 * several rows under one organization once a wallet has been replaced. Reading
 * two raw rows could return the same organization twice and never see a third
 * row where a second organization claims it, which made the ambiguity check
 * depend on the order the database happened to return.
 */
export async function walletOwnership(
  address: string
): Promise<WalletOwnership> {
  const trimmed = address.trim();
  if (trimmed === "") {
    return { kind: "none" };
  }

  const rows = await db
    .selectDistinct({ organizationId: organizationWallets.organizationId })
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
    return { kind: "none" };
  }
  if (owners.length > 1) {
    return { kind: "ambiguous" };
  }
  return { kind: "organization", organizationId: owners[0] as string };
}
