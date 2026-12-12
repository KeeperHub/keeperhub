"use client";

import { useWalletLabel } from "@/components/org-wallets/use-wallet-labels";
import { truncateAddress } from "@/lib/address-utils";
import type { StepSigningWallet } from "@/lib/db/schema";

/** A step the fallback sent: its label and short address. It sits inside the step's toggle, so it holds no controls. */
export function FallbackChip({
  wallet,
}: {
  wallet: StepSigningWallet;
}): React.ReactElement {
  const label = useWalletLabel(wallet.walletId);
  return (
    <span
      className="inline-flex min-w-0 max-w-full shrink items-center gap-1 rounded-full border border-muted-foreground/50 bg-muted px-2 py-0.5 font-medium text-foreground text-xs"
      data-testid="step-fallback-wallet"
      title={`Sent from the fallback wallet ${wallet.address}, because the workflow's wallet was short`}
    >
      <span className="shrink-0">Sent from fallback</span>
      {label && <span className="min-w-0 truncate">{label}</span>}
      <span className="shrink-0 font-mono text-muted-foreground">
        {truncateAddress(wallet.address)}
      </span>
    </span>
  );
}
