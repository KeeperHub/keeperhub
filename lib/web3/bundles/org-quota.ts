import "server-only";

import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizationWallets, pendingTransactions } from "@/lib/db/schema";
import { HOUR_MS } from "@/lib/utils/duration";
import { MAX_BUNDLE_RUNS } from "./bundle-history";

export const DEFAULT_ORG_HOURLY_BUNDLE_LIMIT = 120;
const MIN_SPAN_MS = 1000;

/** BUNDLE_SEND_ORG_HOURLY_LIMIT: bundle sends per organization per rolling hour (default 120). */
export function orgHourlyBundleLimit(
  raw: string | undefined = process.env.BUNDLE_SEND_ORG_HOURLY_LIMIT
): number {
  const value = Number(raw?.trim() || Number.NaN);
  return Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_ORG_HOURLY_BUNDLE_LIMIT;
}

/** Bundle step sends in an hour; estimated when a full row's rate stood in for sends it no longer keeps. */
export type HourlySends = { sends: number; estimated: boolean };

/**
 * Bundle step sends (one per bundleRuns entry: a step run that sent, whatever its blocks) in the hour before
 * `nowMs`, from each nonce row's signing times. A row keeps only its newest MAX_BUNDLE_RUNS: one full of sends
 * all in the hour may have dropped older ones, so its rate over the kept span stands for the hour.
 */
export function bundleSendsInHour(
  rows: readonly (readonly number[])[],
  nowMs: number,
  kept: number = MAX_BUNDLE_RUNS
): HourlySends {
  let sends = 0;
  let estimated = false;
  for (const times of rows) {
    const inHour = times.filter((t) => t > nowMs - HOUR_MS && t <= nowMs);
    if (
      inHour.length > 0 &&
      times.length >= kept &&
      inHour.length === times.length
    ) {
      const span = Math.max(nowMs - Math.min(...inHour), MIN_SPAN_MS);
      const rate = Math.ceil((inHour.length * HOUR_MS) / span);
      estimated ||= rate > inHour.length;
      sends += Math.max(inHour.length, rate);
    } else {
      sends += inHour.length;
    }
  }
  return { sends, estimated };
}

/** The organization's bundle step sends in the last hour, from pending_transactions. */
export async function orgBundleSendsInHour(
  organizationId: string,
  nowMs: number = Date.now()
): Promise<HourlySends> {
  const wallets = await db
    .select({ address: organizationWallets.walletAddress })
    .from(organizationWallets)
    .where(eq(organizationWallets.organizationId, organizationId));
  // pending_transactions keys rows by the lowercase address.
  const addresses = [...new Set(wallets.map((w) => w.address.toLowerCase()))];
  if (addresses.length === 0) {
    return { sends: 0, estimated: false };
  }
  // Every re-sign moves submitted_at, so older rows hold no send in the hour.
  const rows = await db
    .select({
      times: sql<
        (string | number)[] | null
      >`(SELECT array_agg((run->>'signedAt')::bigint) FROM jsonb_array_elements(${pendingTransactions.bundleRuns}) AS run)`,
    })
    .from(pendingTransactions)
    .where(
      and(
        inArray(pendingTransactions.walletAddress, addresses),
        gt(pendingTransactions.submittedAt, new Date(nowMs - HOUR_MS)),
        sql`jsonb_array_length(${pendingTransactions.bundleRuns}) > 0`
      )
    );
  return bundleSendsInHour(
    rows.map((row) =>
      (row.times ?? []).map(Number).filter((t) => Number.isFinite(t))
    ),
    nowMs
  );
}
