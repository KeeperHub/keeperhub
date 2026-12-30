import type { AcceptedRest } from "@/lib/db/schema";
import type {
  DeleteContents,
  MoneyItem,
} from "@/lib/org/delete-contents-types";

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

const sameAsset = (item: MoneyItem, rest: AcceptedRest): boolean =>
  item.chainId === rest.chainId &&
  item.address === rest.address &&
  item.tokenAddress === rest.tokenAddress;

/** Without what the Owner accepted to leave, up to that amount. */
export const notAccepted = (
  money: MoneyItem[],
  accepted: AcceptedRest[]
): MoneyItem[] =>
  money.filter(
    (item) =>
      !accepted.some(
        (rest) => sameAsset(item, rest) && BigInt(item.raw) <= BigInt(rest.raw)
      )
  );

/**
 * What stands in the way of a delete. A token without a known price does not:
 * the Owner confirms those before the delete starts. `sentSince` leaves out
 * what was only just sent, because the delete waits for it. What the Owner
 * `accepted` to leave stays accepted up to that amount, whatever it is worth.
 */
export function deleteBlockers(
  contents: DeleteContents,
  {
    sentSince,
    accepted = [],
  }: { sentSince?: Date; accepted?: AcceptedRest[] } = {}
): DeleteBlocker[] {
  const { payments, plan, invoices } = contents;
  const money = notAccepted(contents.money, accepted);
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
