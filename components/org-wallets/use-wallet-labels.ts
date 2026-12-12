"use client";

import { createContext, useContext, useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { fetchOrgWallets } from "@/lib/wallet/wallet-api";

/** Wallet labels of the active organization, by id; empty until read. */
export function useOrgWalletLabels(): Map<string, string> {
  const organizationId = authClient.useActiveOrganization().data?.id ?? null;
  const [labels, setLabels] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    setLabels(new Map());
    if (!organizationId) {
      return;
    }
    let live = true;
    fetchOrgWallets(organizationId)
      .then((result) => {
        if (live && result.ok) {
          setLabels(
            new Map(result.data.wallets.map((w) => [w.id, w.label] as const))
          );
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [organizationId]);
  return labels;
}

/** The labels above, for rows deep in a table or a run list. */
export const WalletLabelsContext = createContext<Map<string, string>>(
  new Map()
);

/** One wallet's label, or undefined while unread or for a removed wallet. */
export function useWalletLabel(id: string | null): string | undefined {
  const labels = useContext(WalletLabelsContext);
  return id ? labels.get(id) : undefined;
}
