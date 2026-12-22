import "server-only";
import { walletOwnership } from "./wallet-owner";

/**
 * How the account a payload spends from relates to the organization acting.
 *
 * Resolved from the decoded transaction rather than taken from the request, so
 * the answer comes from what will actually be signed and not from what the
 * caller said about itself.
 */
export const SenderRelation = {
  /** The payload names no spending account. */
  ABSENT: "absent",
  /** An address KeeperHub holds for nobody, so no organization's funds move. */
  EXTERNAL: "external",
  /** An account the acting organization owns. */
  OWN: "own",
  /** An account another organization owns. */
  FOREIGN: "foreign",
  /** More than one organization is recorded against the address. */
  AMBIGUOUS: "ambiguous",
} as const;

export type SenderRelation =
  (typeof SenderRelation)[keyof typeof SenderRelation];

export type ResolvedSender =
  | { relation: "absent" | "external" | "own" | "ambiguous" }
  | { relation: "foreign"; ownerOrganizationId: string };

/**
 * Work out whose account a transaction spends from.
 *
 * The organization that owns the account is the one whose rules govern it, so
 * this has to be established before any policy set is loaded. Asking the acting
 * organization's policy about an account it does not own answers a question
 * nobody posed: the organization that would lose the funds has not been
 * consulted, and its answer is the only one that counts.
 */
export async function resolveTransactionSender(
  organizationId: string,
  from: string | null | undefined
): Promise<ResolvedSender> {
  if (!from) {
    return { relation: SenderRelation.ABSENT };
  }

  const owner = await walletOwnership(from);
  if (owner.kind === "none") {
    return { relation: SenderRelation.EXTERNAL };
  }
  if (owner.kind === "ambiguous") {
    return { relation: SenderRelation.AMBIGUOUS };
  }
  return owner.organizationId === organizationId
    ? { relation: SenderRelation.OWN }
    : {
        relation: SenderRelation.FOREIGN,
        ownerOrganizationId: owner.organizationId,
      };
}
