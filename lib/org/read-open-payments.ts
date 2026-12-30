import "server-only";

import { and, eq, gt, inArray, or } from "drizzle-orm";
import { PAYG_PAYMENT_STATUS } from "@/lib/billing/payg/constants";
import { db } from "@/lib/db";
import {
  chains,
  directExecutions,
  organizationWallets,
  type PendingTransaction,
  paygPayments,
  pendingTransactions,
  tempoHeldPayments,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import { type EvmManager, type Opened, openEvm } from "@/lib/org/open-network";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";

// Unused this long after sending, and unknown to every connection: dropped.
const DROPPED_AFTER_MS = 24 * 60 * 60 * 1000;

type OpenPayment =
  | {
      kind: "transaction";
      chainId: number;
      hash: string;
      nonce: number;
      sentAt?: Date;
    }
  // Sent by a run, and its receipt is still missing.
  | { kind: "run"; chainId: number | null; hash: string | null; sentAt: Date }
  | { kind: "held"; chainId: number; id: string }
  | { kind: "payg"; chainId: number; executionId: string; sentAt: Date };

type OpenPayments = {
  open: OpenPayment[];
  /** Networks that could not say whether a payment is still open. */
  unreadable: number[];
  /** Every network that was asked about, or has an unsettled run. */
  networks: number[];
};

const isOld = ({ submittedAt }: PendingTransaction): boolean =>
  submittedAt !== null &&
  Date.now() - submittedAt.getTime() >= DROPPED_AFTER_MS;

/** Every hash signed at the row's nonce: each of them could still land. */
function hashesOf(row: PendingTransaction): string[] {
  return [
    ...new Set([
      row.txHash,
      ...row.bundleRuns.flatMap((run) => [
        ...run.hashes,
        ...(run.public ? [run.public.hash] : []),
      ]),
    ]),
  ];
}

/** Whether any of KeeperHub's connections knows one of these transactions. */
async function isKnown(
  { manager, silent }: Opened<EvmManager>,
  hashes: string[]
): Promise<boolean> {
  const primary = manager.getProvider();
  const fallback = manager.getFallbackProvider();
  const providers =
    fallback && fallback !== primary ? [primary, fallback] : [primary];
  const answers = await Promise.all(
    providers.flatMap((provider) =>
      // Asked directly: only whether there is one matters, not its type.
      hashes.map((hash) => provider.send("eth_getTransactionByHash", [hash]))
    )
  );
  const known = answers.some(Boolean);
  if (silent && !known) {
    throw new Error("A connection that did not answer may know it");
  }
  return known;
}

/** Asks each network about its rows, and names the ones that cannot say. */
async function askNetworks<Row extends { chainId: number }>(
  { rows, off }: { rows: Row[]; off: Set<number> },
  ask: (opened: Opened<EvmManager>, rows: Row[]) => Promise<OpenPayment[]>
): Promise<OpenPayments> {
  const groups = [...Map.groupBy(rows, (row) => row.chainId)];
  const results = await Promise.allSettled(
    groups.map(async ([chainId, group]) =>
      ask(await openEvm({ chainId, switchedOff: off.has(chainId) }), group)
    )
  );
  const found: OpenPayments = {
    open: [],
    unreadable: [],
    networks: groups.map(([chainId]) => chainId),
  };
  for (const [index, result] of results.entries()) {
    const [chainId] = groups[index];
    if (result.status === "fulfilled") {
      found.open.push(...result.value);
    } else {
      logSystemWarn(
        ErrorCategory.NETWORK_RPC,
        "[Delete organization] Could not read open payments",
        result.reason,
        { chain_id: String(chainId) }
      );
      found.unreadable.push(chainId);
    }
  }
  return found;
}

/**
 * The transactions of one network that can still take effect. The network
 * decides, not our status: once its nonce is used, a transaction is confirmed
 * or replaced, whatever we stored.
 */
async function stillOpen(
  opened: Opened<EvmManager>,
  rows: PendingTransaction[]
): Promise<OpenPayment[]> {
  const addresses = [...new Set(rows.map((row) => row.walletAddress))];
  const used = new Map(
    await opened.manager.executeWithFailover((provider) =>
      Promise.all(
        addresses.map(
          async (address) =>
            [
              address,
              await provider.getTransactionCount(address, "latest"),
            ] as const
        )
      )
    )
  );
  const unused = rows.filter(
    (row) => row.nonce >= (used.get(row.walletAddress) ?? 0)
  );
  const verdicts = await Promise.all(
    unused.map(
      async (row) => !isOld(row) || (await isKnown(opened, hashesOf(row)))
    )
  );
  return unused
    .filter((_, index) => verdicts[index])
    .map(({ chainId, txHash, nonce, submittedAt }) => ({
      kind: "transaction",
      chainId,
      hash: txHash,
      nonce,
      ...(submittedAt ? { sentAt: submittedAt } : {}),
    }));
}

async function openTransactions(
  organizationId: string,
  counts: (row: PendingTransaction) => boolean,
  off: Set<number>
): Promise<OpenPayments> {
  const wallets = await db
    .select({ address: organizationWallets.walletAddress })
    .from(organizationWallets)
    .where(eq(organizationWallets.organizationId, organizationId));
  if (wallets.length === 0) {
    return { open: [], unreadable: [], networks: [] };
  }
  const rows = await db
    .select()
    .from(pendingTransactions)
    .where(
      and(
        inArray(
          pendingTransactions.walletAddress,
          wallets.map(({ address }) => address.toLowerCase())
        ),
        // "Dropped" is only what one connection said once.
        inArray(pendingTransactions.status, ["pending", "dropped"])
      )
    );
  return await askNetworks({ rows: rows.filter(counts), off }, stillOpen);
}

/**
 * Held payments of one network that can still move money. One we stored as
 * failed may have been sent all the same, so the network is asked.
 */
async function heldStillOpen(
  opened: Opened<EvmManager>,
  rows: { id: string; chainId: number; status: string; hash: string }[]
): Promise<OpenPayment[]> {
  const verdicts = await Promise.all(
    rows.map(async ({ status, hash }) => {
      if (status === "pending" || status === "broadcasting") {
        return true;
      }
      const receipt = await opened.manager.executeWithFailover((provider) =>
        provider.getTransactionReceipt(hash)
      );
      if (receipt) {
        return false;
      }
      return status === "broadcast" || (await isKnown(opened, [hash]));
    })
  );
  return rows
    .filter((_, index) => verdicts[index])
    .map(({ id, chainId }) => ({ kind: "held", chainId, id }));
}

/** Signed payments that can still be sent, or that were sent and may land. */
async function heldPayments(
  organizationId: string,
  counts: (row: { chainId: number }) => boolean,
  off: Set<number>
): Promise<OpenPayments> {
  const rows = await db
    .select({
      id: tempoHeldPayments.id,
      chainId: tempoHeldPayments.chainId,
      status: tempoHeldPayments.status,
      hash: tempoHeldPayments.precomputedHash,
    })
    .from(tempoHeldPayments)
    .where(
      and(
        eq(tempoHeldPayments.organizationId, organizationId),
        // After this the network itself refuses it.
        gt(tempoHeldPayments.validBefore, Math.floor(Date.now() / 1000)),
        inArray(tempoHeldPayments.status, [
          "pending",
          "broadcasting",
          "broadcast",
          "failed",
        ])
      )
    );
  return await askNetworks({ rows: rows.filter(counts), off }, heldStillOpen);
}

async function unsettledRuns(
  organizationId: string
): Promise<Extract<OpenPayment, { kind: "payg" }>[]> {
  const rows = await db
    .select({
      chainId: paygPayments.chainId,
      executionId: paygPayments.executionId,
      sentAt: paygPayments.createdAt,
    })
    .from(paygPayments)
    .where(
      and(
        eq(paygPayments.organizationId, organizationId),
        eq(paygPayments.status, PAYG_PAYMENT_STATUS.pending)
      )
    );
  return rows.map((row) => ({ kind: "payg" as const, ...row }));
}

type Sent = { chainId?: number; network?: string | null; hash?: string | null };

function chainOf({ chainId, network }: Sent): number | null {
  if (chainId !== undefined) {
    return chainId;
  }
  try {
    return network ? getChainIdFromNetwork(network) : null;
  } catch {
    return null;
  }
}

/**
 * Runs and API calls whose transaction has no receipt yet. For a sponsored
 * send, and some networks, this is its only record. Older ones were dropped.
 */
async function unconfirmedRuns(
  organizationId: string,
  counts: (row: { chainId: number }) => boolean
): Promise<Extract<OpenPayment, { kind: "run" }>[]> {
  const since = new Date(Date.now() - DROPPED_AFTER_MS);
  const [runs, calls] = await Promise.all([
    db
      .select({
        hashes: workflowExecutions.transactionHashes,
        startedAt: workflowExecutions.startedAt,
        completedAt: workflowExecutions.completedAt,
      })
      .from(workflowExecutions)
      .innerJoin(workflows, eq(workflows.id, workflowExecutions.workflowId))
      .where(
        and(
          eq(workflows.organizationId, organizationId),
          eq(workflowExecutions.status, "unconfirmed"),
          or(
            gt(workflowExecutions.startedAt, since),
            gt(workflowExecutions.completedAt, since)
          )
        )
      ),
    db
      .select({
        hash: directExecutions.transactionHash,
        network: directExecutions.network,
        sentAt: directExecutions.createdAt,
      })
      .from(directExecutions)
      .where(
        and(
          eq(directExecutions.organizationId, organizationId),
          eq(directExecutions.status, "unconfirmed"),
          gt(directExecutions.createdAt, since)
        )
      ),
  ]);
  const sends: (Sent & { sentAt: Date })[] = [
    ...calls,
    ...runs.flatMap(({ hashes, startedAt, completedAt }) => {
      const sentAt = completedAt ?? startedAt;
      return hashes.length > 0
        ? hashes.map((entry) => ({ ...entry, sentAt }))
        : [{ sentAt }];
    }),
  ];
  return sends
    .map((send) => ({
      kind: "run" as const,
      chainId: chainOf(send),
      hash: send.hash ?? null,
      sentAt: send.sentAt,
    }))
    .filter(({ chainId }) => chainId === null || counts({ chainId }));
}

/** Money of the organization that is on its way and may still move. */
export async function readOpenPayments(
  organizationId: string,
  options: { testNetworks?: boolean } = {}
): Promise<OpenPayments> {
  const networks = await db
    .select({
      chainId: chains.chainId,
      isEnabled: chains.isEnabled,
      isTestnet: chains.isTestnet,
    })
    .from(chains);
  // The same networks as for balances. One we have no row for still counts.
  const skipped = new Set(
    networks
      .filter((chain) => chain.isTestnet && !options.testNetworks)
      .map((chain) => chain.chainId)
  );
  const counts = (row: { chainId: number }): boolean =>
    !skipped.has(row.chainId);
  const off = new Set(
    networks.filter((chain) => !chain.isEnabled).map(({ chainId }) => chainId)
  );
  // Dropped long ago on a switched-off network: no sign of use.
  const isGone = (row: PendingTransaction): boolean =>
    off.has(row.chainId) && row.status === "dropped" && isOld(row);
  const [transactions, held, allRuns, unconfirmed] = await Promise.all([
    openTransactions(organizationId, (row) => counts(row) && !isGone(row), off),
    heldPayments(organizationId, counts, off),
    unsettledRuns(organizationId),
    unconfirmedRuns(organizationId, counts),
  ]);
  const named = new Set(
    transactions.open.map((one) => (one.kind === "transaction" ? one.hash : ""))
  );
  const runs = allRuns.filter(counts);
  return {
    open: [
      ...held.open,
      ...transactions.open,
      ...unconfirmed.filter(({ hash }) => !named.has(hash ?? "")),
      ...runs,
    ],
    unreadable: [...new Set([...held.unreadable, ...transactions.unreadable])],
    networks: [
      ...new Set([
        ...held.networks,
        ...transactions.networks,
        ...runs.map(({ chainId }) => chainId),
        ...unconfirmed.flatMap(({ chainId }) => chainId ?? []),
      ]),
    ],
  };
}
