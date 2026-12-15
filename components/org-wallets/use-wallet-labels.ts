"use client";

import { createContext, useContext, useMemo } from "react";
import { authClient } from "@/lib/auth-client";
import { useOrgEvmWallets } from "@/lib/wallet/use-org-evm-wallets";

/** Wallet labels of the active organization, by id; empty until read. */
export function useOrgWalletLabels(): Map<string, string> {
  const organizationId = authClient.useActiveOrganization().data?.id ?? null;
  const { wallets } = useOrgEvmWallets(organizationId);
  return useMemo(
    () => new Map(wallets.map((w) => [w.id, w.label] as const)),
    [wallets]
  );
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
