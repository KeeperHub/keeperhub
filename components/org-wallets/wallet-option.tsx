"use client";

import { SelectItem } from "@/components/ui/select";
import { truncateAddress } from "@/lib/address-utils";
import type { WalletChoice } from "@/lib/wallet/wallet-api";

/** One wallet in a Wallet or Fallback select; a note disables it and replaces the address. */
export function WalletOption({
  wallet,
  note,
}: {
  wallet: WalletChoice;
  note?: string;
}): React.ReactElement {
  return (
    <SelectItem
      disabled={note !== undefined}
      title={`${wallet.label} ${wallet.address}`}
      value={wallet.id}
    >
      <span className="flex w-full min-w-0 items-center justify-between gap-3">
        <span className="truncate">{wallet.label}</span>
        <span className="shrink-0 font-mono text-muted-foreground text-xs">
          {note ?? truncateAddress(wallet.address)}
        </span>
      </span>
    </SelectItem>
  );
}
