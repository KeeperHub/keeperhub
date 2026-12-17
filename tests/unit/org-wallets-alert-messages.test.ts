import { describe, expect, it } from "vitest";
import { renderMessage } from "@/lib/notifications/failure-alerts/messages";
import type { WalletShortfallAlert } from "@/lib/org-wallets/alert-view";

const SHORTFALL: WalletShortfallAlert = {
  walletId: "w2",
  walletLabel: "Ops",
  walletAddress: "0x00000000000000000000000000000000000000b2",
  chainId: 1,
  chainName: "Ethereum",
  asset: "native",
  symbol: "ETH",
  decimals: 18,
  neededWei: "1500000000000000000",
  balanceWei: "200000000000000000",
  shortSince: new Date("2026-12-01T00:00:00Z"),
  fundedAt: null,
  workflows: [
    {
      id: "wf1",
      name: "Payroll",
      fallback: {
        label: "Treasury",
        address: "0x00000000000000000000000000000000000000c3",
      },
    },
    { id: "wf2", name: "Rebalance\nnow", fallback: null },
  ],
};

const ORG = {
  orgName: "Acme",
  organizationId: "org_1",
  appUrl: "https://app.example",
};

describe("wallet shortfall messages", () => {
  it("names the wallet, chain, amounts and every workflow that moved", () => {
    const message = renderMessage({
      ...ORG,
      kind: "wallet_fallback",
      shortfall: SHORTFALL,
    });
    expect(message.subject).toBe(
      "[Acme] Wallet Ops ran short of ETH on Ethereum"
    );
    expect(message.text).toContain("held 0.2 ETH");
    expect(message.text).toContain("needed 1.5 ETH");
    expect(message.text).toContain("these 2 workflows");
    expect(message.text).toContain(`Ops address: ${SHORTFALL.walletAddress}`);
    // The wallet to top up is named, not "it" next to the fallback.
    expect(message.text).toContain("Add funds to Ops;");
    expect(message.text).toContain(
      "- Payroll (fallback Treasury 0x00000000000000000000000000000000000000c3)"
    );
    // A name cannot add a line of its own.
    expect(message.text).toContain("- Rebalance now");
    expect(message.text).toContain(
      "https://app.example/settings/org_1/wallets"
    );
    expect(message.html).toContain("<li>Payroll");
    expect(message.chat).toContain("Payroll");
    expect(message.summary).toContain("Ops ran short of ETH on Ethereum");
  });

  it("says the wallet is funded again, without the workflow list", () => {
    const message = renderMessage({
      ...ORG,
      kind: "wallet_funded",
      shortfall: { ...SHORTFALL, fundedAt: new Date() },
    });
    expect(message.subject).toBe(
      "[Acme] Wallet Ops is funded again with ETH on Ethereum"
    );
    expect(message.text).not.toContain("Payroll");
  });

  it("words a daily reminder as still short", () => {
    const message = renderMessage({
      ...ORG,
      kind: "wallet_fallback",
      shortfall: SHORTFALL,
      reminder: true,
    });
    expect(message.subject).toBe(
      "[Acme] Wallet Ops is still short of ETH on Ethereum"
    );
  });

  it("keeps a token symbol to one line", () => {
    const message = renderMessage({
      ...ORG,
      kind: "wallet_fallback",
      shortfall: { ...SHORTFALL, symbol: "USDC\n\nAction needed" },
    });
    expect(message.text).toContain("0.2 USDC Action needed and");
    expect(message.chat).not.toContain("USDC\n");
  });

  it("escapes a wallet label in the email", () => {
    const message = renderMessage({
      ...ORG,
      kind: "wallet_fallback",
      shortfall: { ...SHORTFALL, walletLabel: "<b>x</b>" },
    });
    expect(message.html).not.toContain("<b>x</b>");
  });
});
