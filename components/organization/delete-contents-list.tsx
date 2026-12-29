"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { getOrganizationContents } from "@/lib/api-client";
import { useOrganization } from "@/lib/hooks/use-organization";
import type {
  DeleteContents,
  MoneyItem,
} from "@/lib/org/delete-contents-types";
import { SUPPORT_EMAIL } from "@/lib/social-links";
import { SOLANA_MAINNET_CHAIN_ID } from "@/lib/wallet/raw-balances";

// Anybody can send tokens to a wallet, so a list can be very long.
const SHOWN = 20;

const PLACE: Record<MoneyItem["place"], string> = {
  wallet: "wallet",
  "inactive-wallet": "wallet no longer used",
  safe: "Safe",
};

const PAYMENT: Record<DeleteContents["payments"][number]["kind"], string> = {
  transaction: "A transaction is not confirmed yet",
  held: "A held payment is open",
  payg: "A payment for a run is not settled yet",
};

const dateFormat = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long",
  timeZone: "UTC",
});
const usdFormat = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

function price(amount: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency.toUpperCase(),
  }).format(amount / 100);
}

/** Seven digits are enough to recognize an amount; tiny ones stay readable. */
function shortAmount(amount: string): string {
  const value = Number(amount);
  return value >= 0.000_001
    ? value.toLocaleString("en-US", { maximumFractionDigits: 6 })
    : "less than 0.000001";
}

const short = (text: string): string =>
  text.length > 14 ? `${text.slice(0, 6)}...${text.slice(-4)}` : text;

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <section className="space-y-1">
      <h3 className="font-medium text-sm">{title}</h3>
      {children}
    </section>
  );
}

function MoneyList({ items }: { items: MoneyItem[] }): React.ReactElement {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, SHOWN);
  return (
    <>
      <ul className="space-y-1 text-muted-foreground text-xs">
        {shown.map((item) => (
          <li
            key={`${item.chainId}-${item.address}-${item.tokenAddress ?? ""}`}
          >
            <span className="text-foreground">
              {shortAmount(item.amount)}{" "}
              {item.symbol === item.tokenAddress
                ? item.symbol
                : short(item.symbol)}
            </span>
            {item.usd !== undefined && ` (about ${usdFormat.format(item.usd)})`}
            {` on ${item.network}, ${PLACE[item.place]} ${short(item.address)}`}
            {item.verdict === "unreadable" && ". Its price could not be read"}
          </li>
        ))}
      </ul>
      {shown.length < items.length && (
        <Button onClick={() => setAll(true)} size="sm" variant="outline">
          Show all {items.length}
        </Button>
      )}
    </>
  );
}

function Money({
  contents,
  walletsHref,
  onNavigate,
}: {
  contents: DeleteContents;
  walletsHref: string;
  onNavigate: () => void;
}): React.ReactElement | null {
  const toMove = contents.money.filter((item) => item.verdict !== "confirm");
  const unpriced = contents.money.filter((item) => item.verdict === "confirm");
  const off = contents.money.filter((item) => item.switchedOff);
  const on = contents.money.filter((item) => !item.switchedOff);
  if (contents.money.length === 0) {
    return null;
  }
  return (
    <>
      {toMove.length > 0 && (
        <Section title="Money to withdraw, in this order">
          <MoneyList items={toMove} />
        </Section>
      )}
      {unpriced.length > 0 && (
        <Section title="Tokens without a known price">
          <p className="text-xs">Withdraw the ones you want to keep.</p>
          <MoneyList items={unpriced} />
        </Section>
      )}
      <p className="text-muted-foreground text-xs">
        <Link
          className="font-medium underline"
          href={walletsHref}
          onClick={onNavigate}
        >
          Open Wallets
        </Link>{" "}
        {on.length > 0 && "to withdraw, or "}to export the key and keep the
        wallet. The coin that pays the network fees goes last; a small rest of
        it can stay.
        {contents.money.some((item) => item.place === "safe") &&
          " The main wallet pays the fees for a Safe."}
        {on.some((item) => item.undeployed) &&
          " A Safe that is not deployed yet must be deployed first."}
        {contents.money.some((item) => item.place === "inactive-wallet") &&
          ` For a wallet no longer used, write to ${SUPPORT_EMAIL}.`}
        {on.some((item) => item.chainId === SOLANA_MAINNET_CHAIN_ID) &&
          " Wallets cannot withdraw on Solana: use a workflow or the exported key."}
      </p>
      {off.length > 0 && (
        <Notice tone="warning">
          Switched off in KeeperHub, so nothing can be withdrawn there:{" "}
          {[...new Set(off.map((item) => item.network))].join(", ")}.
          {off.some((item) => item.place !== "inactive-wallet") &&
            " Export the key and move the money with another wallet."}
          {off.some((item) => item.place === "safe" && !item.undeployed) &&
            " For a Safe, use that key as its signer in another Safe app."}
          {off.some((item) => item.undeployed) &&
            ` For a Safe that is not deployed, write to ${SUPPORT_EMAIL}.`}
        </Notice>
      )}
    </>
  );
}

function Plan({
  contents,
  billingHref,
  onNavigate,
}: {
  contents: DeleteContents;
  billingHref: string;
  onNavigate: () => void;
}): React.ReactElement | null {
  const { plan, invoices, debtForSupport } = contents;
  if (plan.state === "none" && invoices.length === 0 && !debtForSupport) {
    return null;
  }
  const end = plan.periodEnd
    ? dateFormat.format(new Date(plan.periodEnd))
    : "the end of the period";
  return (
    <Section title="Plan and invoices">
      <ul className="space-y-1 text-muted-foreground text-xs">
        {plan.state === "live" && (
          <li>
            The paid plan is active. Cancel it under Billing, Change plan. There
            is no refund for the rest of the period.
          </li>
        )}
        {plan.state === "unpaid" && (
          <li>
            A subscription nobody paid for is still open. End it under Billing.
          </li>
        )}
        {plan.state === "ending" && (
          <li>The plan is cancelled and runs until {end}.</li>
        )}
        {plan.state !== "none" && plan.chargesUsageLater && (
          <li>
            Extra usage this period is charged on {end}, also after the delete.
          </li>
        )}
        {invoices.map((invoice) => (
          <li key={invoice.id}>
            An invoice of {price(invoice.amountDue, invoice.currency)} is open.
            {!invoice.url && ` Write to ${SUPPORT_EMAIL}.`}
            {invoice.url && (
              <>
                {" "}
                <a
                  className="font-medium underline"
                  href={invoice.url}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  Pay it
                </a>
              </>
            )}
          </li>
        ))}
        {debtForSupport && (
          <li>
            Extra usage was not paid, and its invoice cannot be paid any more.
            Write to {SUPPORT_EMAIL}.
          </li>
        )}
      </ul>
      {plan.state !== "none" && (
        <p className="text-xs">
          <Link
            className="font-medium underline"
            href={billingHref}
            onClick={onNavigate}
          >
            Open Billing
          </Link>
        </p>
      )}
    </Section>
  );
}

function isEmpty(contents: DeleteContents): boolean {
  return (
    contents.money.length === 0 &&
    contents.payments.length === 0 &&
    contents.invoices.length === 0 &&
    contents.unreadableNetworks.length === 0 &&
    contents.tooManyTokens.length === 0 &&
    contents.plan.state === "none" &&
    !(contents.plan.unreadable || contents.debtForSupport)
  );
}

function statusText(contents: DeleteContents | null): string {
  if (!contents) {
    return "Checking what is still in it. This can take a moment...";
  }
  const where =
    contents.switchedOffNetworks.length > 0 ? "where we could look" : "in it";
  return isEmpty(contents)
    ? `We found no money, open payment or invoice ${where}.`
    : "This is what is still in it.";
}

function Found({
  contents,
  organizationId,
  onNavigate,
}: {
  contents: DeleteContents;
  organizationId: string;
  onNavigate: () => void;
}): React.ReactElement {
  const { organization: active } = useOrganization();
  const base = `/settings/${organizationId}`;
  return (
    <>
      <Money
        contents={contents}
        onNavigate={onNavigate}
        walletsHref={`${base}/wallets`}
      />
      {contents.leftovers.length > 0 && (
        <Section title="Small rests that stay behind">
          <MoneyList items={contents.leftovers} />
        </Section>
      )}
      {contents.feesNeeded.map((fee) => (
        <Notice key={fee.network} tone="warning">
          {fee.amount
            ? `For these withdrawals the main wallet needs about ${fee.amount} more ${fee.symbol} on ${fee.network}. Send it there first.`
            : `We could not read the network fee on ${fee.network}. Make sure that the main wallet has enough ${fee.symbol} there.`}
        </Notice>
      ))}
      {contents.payments.length > 0 && (
        <Section title="Payments on their way">
          <ul className="space-y-1 text-muted-foreground text-xs">
            {contents.payments.map((payment, index) => (
              <li key={payment.hash ?? `${payment.kind}-${index}`}>
                {PAYMENT[payment.kind]} on {payment.network}
                {payment.hash && ` (${short(payment.hash)})`}
              </li>
            ))}
          </ul>
          {contents.payments.some(
            (payment) => payment.kind === "transaction"
          ) && (
            <p className="text-muted-foreground text-xs">
              A transaction usually takes minutes, sometimes up to a day.
            </p>
          )}
          {contents.payments.some((payment) => payment.kind === "held") && (
            <p className="text-xs">
              {active?.id === organizationId ? (
                <Link
                  className="font-medium underline"
                  href="/held-payments"
                  onClick={onNavigate}
                >
                  Open Held payments
                </Link>
              ) : (
                "To see it, switch to this organization and open Held payments."
              )}
            </p>
          )}
        </Section>
      )}
      <Plan
        billingHref={`${base}/billing`}
        contents={contents}
        onNavigate={onNavigate}
      />
      {contents.unreadableNetworks.length > 0 && (
        <Notice role="status" tone="warning">
          Could not be read: {contents.unreadableNetworks.join(", ")}. Try again
          later. If it stays like this, or a network no longer exists, write to{" "}
          {SUPPORT_EMAIL}.
        </Notice>
      )}
      {contents.switchedOffNetworks.length > 0 && (
        <Notice role="status" tone="warning">
          Switched off in KeeperHub, and not checked because we found no sign
          that you used them: {contents.switchedOffNetworks.join(", ")}. If you
          did, export the key and check with another wallet. This does not stop
          the delete.
        </Notice>
      )}
      {contents.tooManyTokens.length > 0 && (
        <Notice role="status" tone="warning">
          More than 100 added tokens on {contents.tooManyTokens.join(", ")}, so
          not all were read and the deletion cannot finish. Write to{" "}
          {SUPPORT_EMAIL}.
        </Notice>
      )}
      {contents.plan.unreadable && (
        <Notice role="status" tone="warning">
          The plan and invoices could not be read. Try again later.
        </Notice>
      )}
      {contents.owedUsdc && (
        <p className="text-muted-foreground text-xs">
          KeeperHub owes this organization {contents.owedUsdc} USDC for runs
          that were not billed. It can only pay for later runs here, and is lost
          when the data is erased. For questions, write to {SUPPORT_EMAIL}.
        </p>
      )}
    </>
  );
}

/**
 * What is still in the organization, and how to empty it. Only informs: the
 * server decides what refuses a delete.
 */
export function DeleteContentsList({
  organizationId,
  onFound,
  onNavigate,
}: {
  organizationId: string;
  /** With null when it could not be read. */
  onFound?: (contents: DeleteContents | null) => void;
  /** A link was followed: close the window. */
  onNavigate: () => void;
}): React.ReactElement {
  const [contents, setContents] = useState<DeleteContents | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    if (contents || failed) {
      return;
    }
    let current = true;
    getOrganizationContents(organizationId)
      .then((found) => {
        if (current) {
          setContents(found);
          onFound?.(found);
        }
      })
      .catch((error: Error) => {
        if (current) {
          setFailed(error.message);
          onFound?.(null);
        }
      });
    return () => {
      current = false;
    };
  }, [organizationId, contents, failed, onFound]);

  if (failed) {
    return (
      <div className="space-y-2">
        <Notice role="status" tone="warning">
          {failed}
        </Notice>
        <Button onClick={() => setFailed(null)} size="sm" variant="outline">
          Check again
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground text-xs" role="status">
        {statusText(contents)}
      </p>
      {contents && (
        <Found
          contents={contents}
          onNavigate={onNavigate}
          organizationId={organizationId}
        />
      )}
    </div>
  );
}
