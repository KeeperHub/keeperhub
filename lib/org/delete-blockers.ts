import type { DeleteContents } from "@/lib/org/delete-contents-types";

export type DeleteBlocker =
  | "money"
  | "payments"
  | "plan"
  | "invoices"
  | "debt"
  | "too-many-tokens"
  | "unreadable";

/** Payments that settle by themselves within minutes after they were sent. */
const SETTLES_BY_ITSELF = new Set(["transaction", "payg"]);

/**
 * What stands in the way of a delete. A token without a known price does not:
 * the Owner confirms those before the delete starts. `sentSince` leaves out
 * what was only just sent, because the delete waits for it.
 */
export function deleteBlockers(
  contents: DeleteContents,
  { sentSince }: { sentSince?: Date } = {}
): DeleteBlocker[] {
  const { money, payments, plan, invoices } = contents;
  const settles = (payment: DeleteContents["payments"][number]): boolean =>
    sentSince !== undefined &&
    SETTLES_BY_ITSELF.has(payment.kind) &&
    payment.sentAt !== undefined &&
    new Date(payment.sentAt) >= sentSince;
  const found: Record<DeleteBlocker, boolean> = {
    money: money.some(({ verdict }) => verdict === "blocks"),
    payments: !payments.every(settles),
    plan: plan.state === "live" || plan.state === "unpaid",
    invoices: invoices.length > 0,
    debt: contents.debtForSupport,
    "too-many-tokens": contents.tooManyTokens.length > 0,
    unreadable:
      plan.unreadable ||
      contents.unreadableNetworks.length > 0 ||
      money.some(({ verdict }) => verdict === "unreadable"),
  };
  return (Object.keys(found) as DeleteBlocker[]).filter((key) => found[key]);
}
