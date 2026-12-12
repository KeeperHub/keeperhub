import "server-only";

import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  chains,
  organizationWallets,
  walletShortfalls,
  workflows,
} from "@/lib/db/schema";

/** One workflow that moved to its fallback, as the alert names it. */
export type ShortfallWorkflow = {
  id: string;
  name: string;
  /** The fallback it moved to; null if that wallet is gone. */
  fallback: { label: string; address: string } | null;
};

/** Everything a wallet shortfall alert says, read when it is sent. */
export type WalletShortfallAlert = {
  walletId: string;
  walletLabel: string;
  walletAddress: string;
  chainId: number;
  chainName: string;
  asset: string;
  symbol: string;
  decimals: number;
  neededWei: string;
  balanceWei: string;
  shortSince: Date;
  fundedAt: Date | null;
  workflows: ShortfallWorkflow[];
};

async function walletsById(
  ids: string[]
): Promise<Map<string, { label: string; address: string }>> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({
      id: organizationWallets.id,
      label: organizationWallets.label,
      address: organizationWallets.walletAddress,
    })
    .from(organizationWallets)
    .where(inArray(organizationWallets.id, ids));
  return new Map(rows.map((row) => [row.id, row]));
}

/** The shortfall with its wallet, chain and workflows; null when gone. */
export async function loadShortfallAlert(
  shortfallId: string
): Promise<WalletShortfallAlert | null> {
  const [row] = await db
    .select()
    .from(walletShortfalls)
    .where(eq(walletShortfalls.id, shortfallId))
    .limit(1);
  if (!row) {
    return null;
  }
  const entries = Array.isArray(row.workflows) ? row.workflows : [];
  const [chain] = await db
    .select({ name: chains.name })
    .from(chains)
    .where(eq(chains.chainId, row.chainId))
    .limit(1);
  const flows =
    entries.length === 0
      ? []
      : await db
          .select({ id: workflows.id, name: workflows.name })
          .from(workflows)
          .where(
            and(
              inArray(
                workflows.id,
                entries.map((entry) => entry.workflowId)
              ),
              isNull(workflows.deletedAt)
            )
          );
  const names = new Map(flows.map((flow) => [flow.id, flow.name]));
  const listed = entries.filter((entry) => names.has(entry.workflowId));
  const wallets = await walletsById([
    row.walletId,
    ...listed.map((entry) => entry.fallbackWalletId),
  ]);
  const wallet = wallets.get(row.walletId);
  if (!wallet) {
    return null;
  }
  return {
    walletId: row.walletId,
    walletLabel: wallet.label,
    walletAddress: wallet.address,
    chainId: row.chainId,
    chainName: chain?.name ?? `chain ${row.chainId}`,
    asset: row.asset,
    symbol: row.assetSymbol,
    decimals: row.assetDecimals,
    neededWei: row.neededWei,
    balanceWei: row.balanceWei,
    shortSince: row.shortSince,
    fundedAt: row.fundedAt,
    workflows: listed.map((entry) => ({
      id: entry.workflowId,
      name: names.get(entry.workflowId) ?? "",
      fallback: wallets.get(entry.fallbackWalletId) ?? null,
    })),
  };
}
