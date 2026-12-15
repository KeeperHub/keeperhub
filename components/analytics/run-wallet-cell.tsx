"use client";

import { ChainNames } from "@/components/org-wallets/chain-names";
import { useWalletLabel } from "@/components/org-wallets/use-wallet-labels";
import { truncateAddress } from "@/lib/address-utils";
import type { StepLog, UnifiedRun } from "@/lib/analytics/types";

// The table's own empty-cell mark.
const NO_VALUE = "-";

function WalletName({
  id,
  address,
}: {
  id: string | null;
  address: string;
}): React.ReactElement {
  const label = useWalletLabel(id);
  return (
    <span
      className="flex min-w-0 flex-col"
      title={label ? `${label} ${address}` : address}
    >
      <span className="truncate text-foreground">
        {label ?? truncateAddress(address)}
      </span>
      {label && (
        <span className="font-mono text-muted-foreground text-xs">
          {truncateAddress(address)}
        </span>
      )}
    </span>
  );
}

/** The run's wallet, and its fallback when the fallback sent. */
export function RunWalletCell({
  run,
}: {
  run: UnifiedRun;
}): React.ReactElement {
  const wallet = run.wallet;
  const fallbackLabel = useWalletLabel(wallet?.fallbackWalletId ?? null);
  if (!wallet) {
    return (
      <td className="py-3 pr-3 text-muted-foreground text-sm">{NO_VALUE}</td>
    );
  }
  const moved =
    wallet.fallbackAddress !== null && wallet.fallbackChainIds.length > 0;
  const fallbackName =
    fallbackLabel ??
    (wallet.fallbackAddress ? truncateAddress(wallet.fallbackAddress) : "");
  return (
    <td
      className="max-w-44 py-3 pr-3 text-sm"
      data-testid="analytics-run-wallet"
    >
      <WalletName address={wallet.address} id={wallet.walletId} />
      {moved && (
        <span
          className="block truncate text-muted-foreground text-xs"
          title={`Fallback ${fallbackName} ${wallet.fallbackAddress ?? ""}`}
        >
          {/* The name first, so a long chain list is what gets cut. */}
          Fallback {fallbackName} sent on{" "}
          <ChainNames chainIds={wallet.fallbackChainIds} />
        </span>
      )}
    </td>
  );
}

/** The wallet one step signed with; empty for steps that did not sign. */
export function StepWalletCell({
  step,
}: {
  step: StepLog;
}): React.ReactElement {
  const signing = step.signingWallet;
  const label = useWalletLabel(signing?.walletId ?? null);
  return (
    <td className="max-w-44 whitespace-nowrap py-1.5 pr-3 text-muted-foreground text-xs">
      {signing ? (
        <span
          className="block truncate"
          title={label ? `${label} ${signing.address}` : signing.address}
        >
          {signing.source === "fallback" && "Sent from fallback: "}
          {label ?? truncateAddress(signing.address)}
        </span>
      ) : (
        NO_VALUE
      )}
    </td>
  );
}
