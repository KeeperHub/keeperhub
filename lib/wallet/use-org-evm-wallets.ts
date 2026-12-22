"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AddWalletStatus } from "@/lib/org-wallets/types";
import type { OrgWalletRow } from "@/lib/wallet/types";
import { fetchOrgWallets } from "@/lib/wallet/wallet-api";

// One empty list, so a reset does not re-render every reader of it.
const NO_WALLETS: OrgWalletRow[] = [];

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
  const [wallets, setWallets] = useState<OrgWalletRow[]>(NO_WALLETS);
  const [addWallet, setAddWallet] = useState<AddWalletStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the newest read may land: an older answer can be another org's.
  const latest = useRef(0);

  const reload = useCallback(async (): Promise<void> => {
    if (!organizationId) {
      return;
    }
    latest.current += 1;
    const read = latest.current;
    const result = await fetchOrgWallets(organizationId);
    if (read !== latest.current) {
      return;
    }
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
    // A switched org shows nothing of the last one while its own read runs.
    setWallets(NO_WALLETS);
    setAddWallet(null);
    setError(null);
    setLoading(true);
    reload().catch(() => undefined);
    return () => {
      latest.current += 1;
    };
  }, [reload]);

  return { wallets, addWallet, loading, error, reload };
}
