"use client";

import { useCallback, useEffect, useState } from "react";
import type { AddWalletStatus } from "@/lib/org-wallets/types";
import type { OrgWalletRow } from "@/lib/wallet/types";
import { fetchOrgWallets } from "@/lib/wallet/wallet-api";

type OrgWalletsState = {
  wallets: OrgWalletRow[];
  addWallet: AddWalletStatus | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
};

/** Every EVM wallet of the org, and whether it can add one. */
export function useOrgEvmWallets(
  organizationId: string | null
): OrgWalletsState {
  const [wallets, setWallets] = useState<OrgWalletRow[]>([]);
  const [addWallet, setAddWallet] = useState<AddWalletStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    if (!organizationId) {
      return;
    }
    const result = await fetchOrgWallets(organizationId);
    if (result.ok) {
      setWallets(result.data.wallets);
      setAddWallet(result.data.addWallet);
      setError(null);
    } else {
      setError("Wallets could not be loaded.");
    }
    setLoading(false);
  }, [organizationId]);

  useEffect(() => {
    reload().catch(() => undefined);
  }, [reload]);

  return { wallets, addWallet, loading, error, reload };
}
