import "server-only";

import type { AcceptedRest } from "@/lib/db/schema";
import { type NoticeEmail, sendNoticeEmail } from "@/lib/email";
import { deleteBlockers, notAccepted } from "@/lib/org/delete-blockers";
import type {
  DeleteContents,
  MoneyItem,
} from "@/lib/org/delete-contents-types";
import {
  currentCancelToken,
  type DeleteRequest,
  givesUpAt,
} from "@/lib/org/delete-request";
import { requestExpiry } from "@/lib/org/request-expiry";
import { appUrl } from "@/lib/site/identity";
import { SUPPORT_EMAIL } from "@/lib/social-links";
import { SOLANA_MAINNET_CHAIN_ID } from "@/lib/wallet/raw-balances";

// Anybody can send tokens to a wallet, so a list can be very long.
const LISTED = 20;

const PLACE: Record<MoneyItem["place"], string> = {
  wallet: "wallet",
  "inactive-wallet": "wallet no longer used",
  safe: "Safe",
};

/** "0.5 ETH in the wallet 0x12... on Ethereum" */
export const moneyLine = (item: MoneyItem): string =>
  `${item.amount} ${item.symbol} in the ${PLACE[item.place]} ${item.address} on ${item.network}`;

/** How to take it out: KeeperHub cannot withdraw everything it can read. */
function toMove(item: MoneyItem): string {
  const line = moneyLine(item);
  if (
    item.place === "inactive-wallet" ||
    (item.switchedOff && item.undeployed)
  ) {
    return `${line}: you cannot withdraw it yourself, write to ${SUPPORT_EMAIL}`;
  }
  if (item.switchedOff) {
    const how =
      item.place === "safe"
        ? "use it as the signer of this Safe in another Safe app"
        : "use another wallet";
    return `Move ${line}. ${item.network} is switched off in KeeperHub, so export the key under Wallets and ${how}`;
  }
  if (item.chainId === SOLANA_MAINNET_CHAIN_ID) {
    return `Move ${line} with a workflow or the exported key: the wallet page cannot withdraw on Solana`;
  }
  return `Withdraw ${line}`;
}

/** What still stands in the way, in words; empty when nothing does. */
export function stillInTheWay(
  contents: DeleteContents,
  accepted: AcceptedRest[]
): string[] {
  const blockers = new Set(deleteBlockers(contents, { accepted }));
  const lines: string[] = [];
  const money = notAccepted(contents.money, accepted);
  if (blockers.has("money")) {
    lines.push(
      ...money.filter(({ verdict }) => verdict === "blocks").map(toMove)
    );
  }
  if (blockers.has("payments")) {
    lines.push(
      ...contents.payments.map(({ kind, network }) =>
        kind === "held"
          ? `Cancel the held payment on ${network}, or send it if the network is not switched off in KeeperHub`
          : `A payment on ${network} is not settled yet`
      )
    );
  }
  if (blockers.has("plan")) {
    lines.push("Cancel the paid plan under Billing");
  }
  if (blockers.has("invoices")) {
    lines.push("Pay the open invoices under Billing");
  }
  if (blockers.has("debt")) {
    lines.push(`Extra usage is not paid: write to ${SUPPORT_EMAIL}`);
  }
  if (blockers.has("too-many-tokens")) {
    lines.push(
      `There are more added tokens than we read on ${contents.tooManyTokens.join(", ")}: write to ${SUPPORT_EMAIL}`
    );
  }
  if (blockers.has("unreadable")) {
    const again = "We try again by ourselves.";
    if (contents.unreadableNetworks.length > 0) {
      lines.push(
        `We could not read ${contents.unreadableNetworks.join(", ")}. ${again} If it stays like this, or a network no longer exists, write to ${SUPPORT_EMAIL}.`
      );
    }
    if (contents.plan.unreadable) {
      lines.push(`We could not read the plan and the invoices. ${again}`);
    }
    lines.push(
      ...money
        .filter(({ verdict }) => verdict === "unreadable")
        .map(
          (item) =>
            `We could not read the price of ${moneyLine(item)}. Take it out, or wait until we try again.`
        )
    );
  }
  return shortened(lines);
}

function shortened(lines: string[]): string[] {
  const more = lines.length - LISTED;
  return more > 0
    ? [...lines.slice(0, LISTED), `And ${more} more, listed in the app`]
    : lines;
}

/** Tokens without a known price: they do not block, and are lost if left. */
const staysBehind = ({ money }: DeleteContents): string[] =>
  shortened(
    money.filter(({ verdict }) => verdict === "confirm").map(moneyLine)
  );

type About = { request: DeleteRequest; organizationName: string };

const cancelLink = async (request: DeleteRequest) => ({
  link: `${appUrl()}/organization-deletion/${await currentCancelToken(request)}`,
  linkLabel: "Cancel the deletion",
});

/** To every address of the Owner; how many the email service accepted. */
async function tellOwner(
  { request, organizationName }: About,
  mail: Omit<NoticeEmail, "email" | "footer">
): Promise<number> {
  const send = (email: string): Promise<boolean> =>
    sendNoticeEmail({
      ...mail,
      email,
      footer: `You get this because you own ${organizationName}, or did when the deletion was asked for.`,
    });
  let accepted = 0;
  for (const email of request.emails) {
    // Once more for each: the old address may be the only one the Owner reads.
    accepted += (await send(email)) || (await send(email)) ? 1 : 0;
  }
  return accepted;
}

const listOf = (title: string, lines: string[]): string[] =>
  lines.length > 0 ? [title, ...lines.map((line) => `- ${line}`)] : [];

/** At the start, and again a day before the end. */
export async function sendRequestedEmail(
  about: About,
  contents: DeleteContents | null,
  reminder = false
): Promise<number> {
  const { request, organizationName: org } = about;
  const lines = contents ? stillInTheWay(contents, request.accepted) : [];
  const when = requestExpiry(request.deleteAfter);
  return tellOwner(about, {
    subject: reminder
      ? `${org} will be deleted on ${when}`
      : `${request.requesterName} asked to delete ${org}`,
    title: `${org} will be deleted on ${when}`,
    paragraphs: [
      `${request.requesterName} asked to delete ${org} on KeeperHub. It will be deleted on ${when}.`,
      `If this is right, you do not need to confirm it again.${lines.length > 0 ? " Solve what is listed below before then: otherwise the deletion waits for up to 7 days and is given up after that." : ""}`,
      ...listOf("Still to do:", lines),
      ...listOf(
        "Tokens without a known price. They stay behind unless you withdraw them:",
        contents ? staysBehind(contents) : []
      ),
      ...listOf(
        "Switched off in KeeperHub, and not checked because we found no sign that you used them. If you did, check them yourself:",
        contents?.switchedOffNetworks ?? []
      ),
      "If this is a mistake, cancel it with the button below. It works without signing in.",
      `If you did not ask for this and it came from your account, cancel first. Then sign out the other sessions and set up a new authenticator, both under Settings > Account security. If you cannot, or if it starts again, write to ${SUPPORT_EMAIL}.`,
    ],
    ...(await cancelLink(request)),
    failure: "organization delete request notice",
  });
}

/** Once, when the time is over and something is still in the way. */
export async function sendWaitingEmail(
  about: About,
  lines: string[]
): Promise<number> {
  const { request, organizationName: org } = about;
  const until = givesUpAt(request) ?? request.deleteAfter;
  return tellOwner(about, {
    subject: `${org} could not be deleted yet`,
    title: `${org} could not be deleted yet`,
    paragraphs: [
      ...(lines.length > 0
        ? [
            `The time to delete ${org} came, but something is still in the way.`,
            ...listOf("Still to do:", lines),
            "The deletion continues by itself when this is solved.",
          ]
        : [
            `We started to delete ${org}, but could not finish it. You do not need to do anything.`,
          ]),
      `We try again until ${requestExpiry(until)}, then we give up and ${org} stays.`,
      "You can still cancel it.",
    ],
    ...(await cancelLink(request)),
    failure: "organization delete waiting notice",
  });
}

/** `planUntil`: the end of a plan the Owner had cancelled for the delete. */
export function sendCancelledEmail(
  about: About,
  by: string,
  planUntil: Date | null
): Promise<number> {
  const { organizationName: org } = about;
  return tellOwner(about, {
    subject: `The deletion of ${org} was cancelled`,
    title: `${org} stays`,
    paragraphs: [
      `The deletion of ${org} was cancelled ${by}. Nothing was deleted.`,
      ...(planUntil
        ? [
            `The plan you cancelled before stays cancelled. It is valid until ${requestExpiry(planUntil)}, and you can turn it on again under Billing.`,
          ]
        : []),
      "To delete the organization later, you ask for it again and wait 72 hours again.",
    ],
    failure: "organization delete cancelled notice",
  });
}

/** The request ended by itself, for example because the Owner changed. */
export function sendEndedEmail(about: About, reason: string): Promise<number> {
  const { organizationName: org } = about;
  return tellOwner(about, {
    subject: `${org} will not be deleted`,
    title: `${org} will not be deleted`,
    paragraphs: [
      `The request to delete ${org} has ended, because ${reason}. Nothing was deleted by it.`,
      `Questions: ${SUPPORT_EMAIL}.`,
    ],
    failure: "organization delete ended notice",
  });
}

export function sendGivenUpEmail(
  about: About,
  lines: string[]
): Promise<number> {
  const { organizationName: org } = about;
  return tellOwner(about, {
    subject: `${org} was not deleted`,
    title: `${org} was not deleted`,
    paragraphs: [
      `We tried to delete ${org} for 7 days, but ${lines.length > 0 ? "something was still in the way" : "the last try could not be finished"}. Nothing was deleted and it works as before.`,
      ...listOf("This was in the way:", lines),
      `You can ask for the deletion again at any time. If you cannot solve it, write to ${SUPPORT_EMAIL}.`,
    ],
    failure: "organization delete given up notice",
  });
}
