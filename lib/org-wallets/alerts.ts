import "server-only";

import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { type ShortfallWorkflowEntry, walletShortfalls } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import {
  type ChannelConfig,
  loadChannels,
  loadOrgPolicy,
  resolveRecipientEmails,
} from "@/lib/notifications/failure-alerts/policy";
import {
  buildMessageRows,
  insertDeliveries,
} from "@/lib/notifications/failure-alerts/queue-rows";
import { isFailureAlertsEnabledForOrg } from "@/lib/notifications/failure-alerts/rollout";
import { loadOrgMembers } from "@/lib/notifications/org-recipients";
import { generateId } from "@/lib/utils/id";
import { WALLET_ALERT_KIND } from "./constants";
import type { CoveredAmount, ShortfallRecord, WalletAlertKind } from "./types";

const STALE_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Who wallet alerts go to: the org's alert people and chat methods. */
type Audience = { emails: string[]; channels: ChannelConfig[] };

async function loadAudience(organizationId: string): Promise<Audience | null> {
  if (!isFailureAlertsEnabledForOrg(organizationId)) {
    return null;
  }
  const [policy, members, channels] = await Promise.all([
    loadOrgPolicy(organizationId),
    loadOrgMembers(organizationId),
    loadChannels(organizationId, null),
  ]);
  // The organization's alerts are paused: nothing is sent.
  if (policy.pausedUntil && policy.pausedUntil > new Date()) {
    return null;
  }
  return {
    emails: resolveRecipientEmails(policy.recipientUserIds, members),
    channels,
  };
}

/** Queues one wallet alert; false when nobody is to be told (off or paused). */
async function queueAlert(
  tx: Tx,
  audience: Audience | null,
  organizationId: string,
  shortfallId: string,
  kind: WalletAlertKind,
  sequence: number
): Promise<boolean> {
  if (!audience) {
    return false;
  }
  await insertDeliveries(
    buildMessageRows({
      scope: `shortfall:${shortfallId}`,
      organizationId,
      incidentId: null,
      kind,
      sequence,
      ...audience,
      includePagerDuty: false,
      // Rendered from the row when sent, so it lists every workflow so far.
      context: { shortfallId, reminder: sequence > 0 },
      now: new Date(),
    }),
    tx
  );
  return true;
}

function openRow(record: ShortfallRecord) {
  return and(
    eq(walletShortfalls.walletId, record.walletId),
    eq(walletShortfalls.chainId, record.chainId),
    eq(walletShortfalls.assetKey, record.shortfall.assetKey),
    isNull(walletShortfalls.fundedAt)
  );
}

/** The workflow listed once, with the fallback it moved to last. */
function withWorkflow(
  workflows: ShortfallWorkflowEntry[],
  entry: ShortfallWorkflowEntry | null
): ShortfallWorkflowEntry[] {
  if (!entry) {
    return workflows;
  }
  const listed = workflows.some((item) => item.workflowId === entry.workflowId);
  return listed
    ? workflows.map((item) =>
        item.workflowId === entry.workflowId ? entry : item
      )
    : [...workflows, entry];
}

type OpenShortfall = {
  id: string;
  workflows: ShortfallWorkflowEntry[];
  shortSince: Date;
  lastMovedAt: Date;
  alertedAt: Date | null;
};

/** Adds the workflow and the latest amounts; alerts if never told or told a day ago.
 * False when the row was stale and is now closed, so a new one opens. */
async function updateOpen(
  tx: Tx,
  row: OpenShortfall,
  record: ShortfallRecord,
  entry: ShortfallWorkflowEntry | null
): Promise<boolean> {
  const now = Date.now();
  // No move for a week: likely funded with no checked send since. Start afresh.
  if (now - row.lastMovedAt.getTime() >= STALE_MS) {
    await tx
      .update(walletShortfalls)
      .set({ fundedAt: new Date(now) })
      .where(eq(walletShortfalls.id, row.id));
    return false;
  }
  await tx
    .update(walletShortfalls)
    .set({
      workflows: withWorkflow(row.workflows, entry),
      neededWei: record.shortfall.neededWei.toString(),
      balanceWei: record.shortfall.balanceWei.toString(),
      lastMovedAt: new Date(now),
    })
    .where(eq(walletShortfalls.id, row.id));
  const due = row.alertedAt === null || now - row.alertedAt.getTime() >= DAY_MS;
  if (!due) {
    return true;
  }
  // Never told (alerts were off or paused): the first message. Else a reminder
  // whose day count keeps each one distinct.
  const sequence =
    row.alertedAt === null
      ? 0
      : Math.max(1, Math.floor((now - row.shortSince.getTime()) / DAY_MS));
  const queued = await queueAlert(
    tx,
    await loadAudience(record.organizationId),
    record.organizationId,
    row.id,
    WALLET_ALERT_KIND.FALLBACK_USED,
    sequence
  );
  if (queued) {
    await tx
      .update(walletShortfalls)
      .set({ alertedAt: new Date(now) })
      .where(eq(walletShortfalls.id, row.id));
  }
  return true;
}

/**
 * A workflow moved to its fallback because its wallet was short of one asset
 * on a chain. The first move opens the shortfall and alerts; later ones add
 * their workflow and the latest amounts, and alert again a day after the last.
 */
export async function recordShortfall(record: ShortfallRecord): Promise<void> {
  const entry = record.workflowId
    ? {
        workflowId: record.workflowId,
        fallbackWalletId: record.fallbackWalletId,
      }
    : null;
  await db.transaction(async (tx) => {
    // Again when a row was closed (funded, or stale) between insert and read.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const id = generateId();
      const opened = await tx
        .insert(walletShortfalls)
        .values({
          id,
          organizationId: record.organizationId,
          walletId: record.walletId,
          chainId: record.chainId,
          assetKey: record.shortfall.assetKey,
          asset: record.shortfall.asset,
          assetSymbol: record.symbol,
          assetDecimals: record.decimals,
          neededWei: record.shortfall.neededWei.toString(),
          balanceWei: record.shortfall.balanceWei.toString(),
          workflows: entry ? [entry] : [],
        })
        .onConflictDoNothing({
          target: [
            walletShortfalls.walletId,
            walletShortfalls.chainId,
            walletShortfalls.assetKey,
          ],
          where: sql`${walletShortfalls.fundedAt} is null`,
        })
        .returning({ id: walletShortfalls.id });
      if (opened[0]) {
        await updateOpen(
          tx,
          {
            id,
            workflows: [],
            shortSince: new Date(),
            lastMovedAt: new Date(),
            alertedAt: null,
          },
          record,
          entry
        );
        return;
      }
      const [row] = await tx
        .select({
          id: walletShortfalls.id,
          workflows: walletShortfalls.workflows,
          shortSince: walletShortfalls.shortSince,
          lastMovedAt: walletShortfalls.lastMovedAt,
          alertedAt: walletShortfalls.alertedAt,
        })
        .from(walletShortfalls)
        .where(openRow(record))
        .for("update");
      if (row && (await updateOpen(tx, row, record, entry))) {
        return;
      }
    }
  });
}

/**
 * The wallet covered a send on this chain: close each open shortfall of an
 * asset it was seen to hold at least as much of as that shortfall needed.
 */
export async function closeShortfalls(
  organizationId: string,
  walletId: string,
  chainId: number,
  covered: CoveredAmount[]
): Promise<void> {
  if (covered.length === 0) {
    return;
  }
  const coveredNow = or(
    ...covered.map((item) =>
      and(
        eq(walletShortfalls.assetKey, item.assetKey),
        lte(walletShortfalls.neededWei, item.amount.toString())
      )
    )
  );
  const where = and(
    eq(walletShortfalls.walletId, walletId),
    eq(walletShortfalls.chainId, chainId),
    isNull(walletShortfalls.fundedAt),
    coveredNow
  );
  const open = await db
    .select({ id: walletShortfalls.id })
    .from(walletShortfalls)
    .where(where)
    .limit(1);
  if (open.length === 0) {
    return;
  }
  const audience = await loadAudience(organizationId);
  await db.transaction(async (tx) => {
    const closed = await tx
      .update(walletShortfalls)
      .set({ fundedAt: new Date() })
      .where(where)
      .returning({
        id: walletShortfalls.id,
        alertedAt: walletShortfalls.alertedAt,
      });
    // Only a shortfall people were told about gets a "funded again".
    for (const row of closed.filter((item) => item.alertedAt !== null)) {
      await queueAlert(
        tx,
        audience,
        organizationId,
        row.id,
        WALLET_ALERT_KIND.FUNDED_AGAIN,
        0
      );
    }
  });
}
