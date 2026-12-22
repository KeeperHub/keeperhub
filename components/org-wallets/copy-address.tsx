"use client";

import { Check, Copy } from "lucide-react";
import { useCopiedFlag } from "@/lib/hooks/use-copied-flag";

/** Copies a wallet address; the padding gives a finger-sized target. */
export function CopyAddress({
  address,
  label,
}: {
  address: string;
  label: string | undefined;
}): React.ReactElement {
  const [copied, markCopied] = useCopiedFlag();
  return (
    <button
      aria-label={
        copied ? "Address copied" : `Copy ${label ?? "wallet"} address`
      }
      className="-m-1 shrink-0 rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      onClick={(event) => {
        // Rows around it may be clickable, and a menu must stay open.
        event.preventDefault();
        event.stopPropagation();
        markCopied(address);
      }}
      title={address}
      type="button"
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}
