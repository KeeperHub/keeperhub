"use client";

import { atom, useAtomValue } from "jotai";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  fetchWorkflowWallet,
  type WalletChoice,
  type WorkflowWallet,
} from "@/lib/wallet/wallet-api";

const WORKFLOW_PATH = /^\/workflows\/([^/]+)/;

/** Bumped after a workflow's wallets are saved, so every view reads them again. */
export const workflowWalletRevisionAtom = atom(0);

export type OpenWorkflowWallets = {
  setting: WorkflowWallet;
  wallet: WalletChoice;
  fallback: WalletChoice | null;
};

/**
 * The open workflow's wallets, on an editor page of an org with more than one
 * wallet. A new `refresh` value reads them again, e.g. when the menu opens.
 */
export function useOpenWorkflowWallet(
  refresh?: unknown
): OpenWorkflowWallets | null {
  const pathname = usePathname();
  const workflowId = pathname?.match(WORKFLOW_PATH)?.[1] ?? null;
  const [setting, setSetting] = useState<WorkflowWallet | null>(null);
  const revision = useAtomValue(workflowWalletRevisionAtom);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh and revision only ask for a new read
  useEffect(() => {
    if (!workflowId) {
      setSetting(null);
      return;
    }
    let live = true;
    fetchWorkflowWallet(workflowId)
      .then((result) => {
        if (live && result.ok) {
          setSetting(result.data);
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [workflowId, refresh, revision]);
  if (
    !setting ||
    setting.workflowId !== workflowId ||
    setting.wallets.length < 2
  ) {
    return null;
  }
  const byId = (id: string | null): WalletChoice | undefined =>
    setting.wallets.find((wallet) => wallet.id === id);
  const wallet = byId(setting.walletId);
  return wallet
    ? { setting, wallet, fallback: byId(setting.fallbackWalletId) ?? null }
    : null;
}
