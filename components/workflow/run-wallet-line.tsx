"use client";

import { Wallet } from "lucide-react";
import { ChainNames } from "@/components/org-wallets/chain-names";
import { CopyAddress } from "@/components/org-wallets/copy-address";
import { useWalletLabel } from "@/components/org-wallets/use-wallet-labels";
import { truncateAddress } from "@/lib/address-utils";
import type { RunWallet } from "@/lib/org-wallets/run-wallet-view";

/** A wallet's label, short address and a copy button. */
export function NamedWallet({
  label,
  address,
}: {
  label: string | undefined;
  address: string;
}): React.ReactElement {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      {label && (
        <span
          className="min-w-0 truncate font-medium text-foreground"
          title={label}
        >
          {label}
        </span>
      )}
      <span className="shrink-0 font-mono" title={address}>
        {truncateAddress(address)}
      </span>
      <span className="shrink-0">
        <CopyAddress address={address} label={label} />
      </span>
    </span>
  );
}

/** The run's wallet, and the chains where its fallback sent instead. */
export function RunWalletLine({
  wallet,
}: {
  wallet: RunWallet;
}): React.ReactElement {
  const label = useWalletLabel(wallet.walletId);
  const fallbackLabel = useWalletLabel(wallet.fallbackWalletId);
  const moved =
    wallet.fallbackAddress !== null && wallet.fallbackChainIds.length > 0;
  return (
    <div
      className="flex flex-col gap-1 px-4 pt-2 text-muted-foreground text-xs"
      data-testid="run-wallet"
    >
      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pr-1">
        <Wallet aria-hidden="true" className="size-3 shrink-0" />
        Wallet
        <NamedWallet address={wallet.address} label={label} />
      </span>
      {moved && wallet.fallbackAddress && (
        <span
          className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pr-1 pl-4.5"
          data-testid="run-wallet-fallback"
        >
          Fallback sent on <ChainNames chainIds={wallet.fallbackChainIds} />
          <NamedWallet address={wallet.fallbackAddress} label={fallbackLabel} />
        </span>
      )}
    </div>
  );
}
