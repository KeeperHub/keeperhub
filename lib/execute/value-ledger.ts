import "server-only";

import {
  and,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { formatEther, formatUnits } from "viem";
import { db } from "@/lib/db";
import { chains } from "@/lib/db/schema";
import {
  directExecutions,
  organizationSpendCaps,
  orgValueReservations,
  pendingTransactions,
} from "@/lib/db/schema-extensions";
import { DAILY_CAP_EXCEEDED } from "@/lib/execute/daily-cap-text";
import {
  isOrgHalted,
  ORG_HALTED_REASON,
} from "@/lib/execute/org-circuit-breaker";
import { parseNodeNativeValueWei } from "@/lib/execute/reserved-value";
import {
  getDefaultDailyGasTopUpCapMicroUsd,
  getDefaultDailySolanaValueCapLamports,
  getDefaultDailyValueCapWei,
} from "@/lib/execute/spend-cap-defaults";
import { logSecurityEvent } from "@/lib/logging";
import {
  type BundleStepPosition,
  bundleStepPosition,
} from "@/lib/web3/send-mode";

// In-flight rows older than this are treated as stale (crashed pod / lost
// process) and drop out of the cap SUM, matching the direct-execution
// concurrency limiter, so a stuck reservation cannot hold the cap all day.
// Unconfirmed rows are exempt: the transaction is on chain and may have moved
// the funds, so it keeps counting until the reconciler settles it.
const STALE_INFLIGHT_MINUTES = 15;

// A reservation with no bundle nonce: settled all day, reserved within the stale
// window. A held one without a nonce is never written; it counts all day.
const unlinkedRowCounts = sql`CASE
  WHEN ${orgValueReservations.status} IN ('settled', 'held') THEN true
  WHEN ${orgValueReservations.status} = 'reserved' THEN ${orgValueReservations.createdAt} > now() - interval '${sql.raw(String(STALE_INFLIGHT_MINUTES))} minutes'
  ELSE false END`;

/**
 * A bundle step's reservation ref: its run, For Each iteration, loop-back pass
 * (above 0 only, as "@pass") and node, so a landing is matched to the step that signed it.
 */
export function bundleStepRef(
  step: { executionId: string; nodeId: string } & BundleStepPosition
): string {
  const { iterationIndex, loopPass } = bundleStepPosition(step);
  // Before the node id, which may hold any character: the field ends at the first colon.
  const pass = loopPass === undefined ? "" : `@${loopPass}`;
  return `${step.executionId}:${iterationIndex ?? ""}${pass}:${step.nodeId}`;
}

// bundleStepRef of a bundle_runs entry, in SQL; a stored pass 0 reads as none, as bundleStepRef has it.
const stepRefOf = (run: SQL): SQL =>
  sql`(${run}->>'executionId') || ':' || COALESCE(${run}->'node'->>'iterationIndex', '') || COALESCE('@' || NULLIF(${run}->'node'->>'loopPass', '0'), '') || ':' || (${run}->'node'->>'id')`;
const entryStepRef = stepRefOf(sql`entry.run`);

/**
 * A reservation whose bundle was recorded at (chain, wallet, nonce) counts,
 * at any age, while that bundle may still move value: its row is pending or
 * dropped, or confirmed with a hash of the reservation's step. Once another
 * transaction uses the nonce it counts 0. Only one of them can be mined, so
 * the reservations at one nonce count once, as the largest (bundleNonceTotals).
 * Residuals that count 0: a landing whose entry was pruned from bundle_runs,
 * and a reorg that changes which transaction holds the nonce (both rare).
 */
const linkedRowCounts = sql`(${pendingTransactions.status} IS NULL
  OR ${pendingTransactions.status} IN ('pending', 'dropped')
  OR (${pendingTransactions.status} = 'confirmed' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(${pendingTransactions.bundleRuns}) AS entry(run)
    WHERE entry.run->'hashes' ? ${pendingTransactions.txHash}
      AND ${entryStepRef} = ${orgValueReservations.ref})))`;

// The row's current send is the reservation's own step: a bundle (not a plain send) whose newest entry is the step's.
// The upsert that sets lastTargetBlock also appends that entry and sets the row's run, so the run needs no check.
const currentSendIsStep = sql`(${pendingTransactions.lastTargetBlock} IS NOT NULL
  AND ${stepRefOf(sql`(${pendingTransactions.bundleRuns} -> -1)`)} = ${orgValueReservations.ref})`;

/** One nonce's bundle value today: the largest reservation, and whether it may still land. */
type BundleNonceTotal = {
  chainId: number | null;
  walletAddress: string | null;
  valueWei: string;
  rowStatus: string | null;
  networkName: string | null;
  symbol: string | null;
};

/** Today's bundle reservations that count, one total per (chain, wallet, nonce). */
function bundleNonceTotals(
  executor: Executor,
  organizationId: string,
  todayStart: Date
): Promise<BundleNonceTotal[]> {
  const reservations = orgValueReservations;
  return executor
    .select({
      chainId: reservations.bundleChainId,
      walletAddress: reservations.bundleWalletAddress,
      valueWei: sql<string>`MAX(CAST(${reservations.valueWei} AS NUMERIC))::text`,
      rowStatus: pendingTransactions.status,
      networkName: chains.name,
      symbol: chains.symbol,
    })
    .from(reservations)
    .leftJoin(
      pendingTransactions,
      and(
        eq(pendingTransactions.walletAddress, reservations.bundleWalletAddress),
        eq(pendingTransactions.chainId, reservations.bundleChainId),
        eq(pendingTransactions.nonce, reservations.bundleNonce)
      )
    )
    .leftJoin(chains, eq(chains.chainId, reservations.bundleChainId))
    .where(
      and(
        eq(reservations.organizationId, organizationId),
        ne(reservations.status, "released"),
        gte(reservations.createdAt, todayStart),
        isNotNull(reservations.bundleNonce),
        linkedRowCounts
      )
    )
    .groupBy(
      reservations.bundleChainId,
      reservations.bundleWalletAddress,
      reservations.bundleNonce,
      pendingTransactions.status,
      chains.name,
      chains.symbol
    );
}

const sumWei = (totals: readonly { valueWei: string }[]): bigint =>
  totals.reduce((sum, total) => sum + BigInt(total.valueWei), BigInt(0));

// biome-ignore lint/suspicious/noExplicitAny: accept either the app db or a tx
type Executor = any;

/**
 * Total native value (wei) an org has moved / has in-flight today, summed across
 * BOTH stores so every path counts against the same cap: direct-execution rows
 * (`direct_executions.value_wei`, set by the direct API routes) and the value
 * ledger (`org_value_reservations`, set by workflow + protocol executions).
 *
 * Settled/completed rows count for the whole UTC day; in-flight (pending/running
 * or reserved) rows only within the stale window, so a stuck row ages out. A
 * reservation whose bundle was recorded follows its nonce instead (linkedRowCounts).
 * Runs inside the caller's transaction so it is consistent with the FOR UPDATE.
 */
export async function sumOrgValueTodayWei(
  executor: Executor,
  organizationId: string
): Promise<bigint> {
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);

  const directRows = await executor
    .select({
      totalWei: sql<string>`COALESCE(SUM(CAST(${directExecutions.valueWei} AS NUMERIC)), 0)::text`,
    })
    .from(directExecutions)
    .where(
      and(
        eq(directExecutions.organizationId, organizationId),
        ne(directExecutions.status, "failed"),
        gte(directExecutions.createdAt, todayStart),
        sql`(${directExecutions.status} IN ('completed', 'unconfirmed') OR ${directExecutions.createdAt} > now() - interval '${sql.raw(String(STALE_INFLIGHT_MINUTES))} minutes')`
      )
    );

  const ledgerRows = await executor
    .select({
      totalWei: sql<string>`COALESCE(SUM(CAST(${orgValueReservations.valueWei} AS NUMERIC)), 0)::text`,
    })
    .from(orgValueReservations)
    .where(
      and(
        eq(orgValueReservations.organizationId, organizationId),
        ne(orgValueReservations.status, "released"),
        gte(orgValueReservations.createdAt, todayStart),
        isNull(orgValueReservations.bundleNonce),
        unlinkedRowCounts
      )
    );
  const bundles = await bundleNonceTotals(executor, organizationId, todayStart);

  const direct = BigInt(directRows[0]?.totalWei ?? "0");
  const ledger = BigInt(ledgerRows[0]?.totalWei ?? "0");
  return direct + ledger + sumWei(bundles);
}

// The wallets a refusal names at most; the rest are counted.
const MAX_NAMED_HOLDS = 3;

/** Bundle value that may still land, per wallet and network. */
function heldByWallet(totals: readonly BundleNonceTotal[]): {
  label: string;
  valueWei: bigint;
  symbol: string | null;
}[] {
  const held = new Map<
    string,
    { label: string; valueWei: bigint; symbol: string | null }
  >();
  for (const total of totals) {
    if (total.rowStatus === "confirmed") {
      continue;
    }
    const network = total.networkName ?? `chain ${total.chainId}`;
    const key = `${total.chainId}:${total.walletAddress}`;
    const entry = held.get(key) ?? {
      label: `wallet ${total.walletAddress} on ${network}`,
      valueWei: BigInt(0),
      symbol: total.symbol,
    };
    entry.valueWei += BigInt(total.valueWei);
    held.set(key, entry);
  }
  return [...held.values()];
}

/**
 * The wei cap's refusal. When bundles that have not been mined but may still
 * land hold part of the day's total, it says how much, on which wallet and
 * network, and how the hold ends.
 */
export async function dailyValueCapRefusal(
  executor: Executor,
  organizationId: string
): Promise<string> {
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  const holds = heldByWallet(
    await bundleNonceTotals(executor, organizationId, todayStart)
  );
  if (holds.length === 0) {
    return DAILY_CAP_EXCEEDED;
  }
  const named = holds
    .slice(0, MAX_NAMED_HOLDS)
    .map(
      (hold) =>
        `${formatEther(hold.valueWei)} ${hold.symbol ?? "(native token)"} from ${hold.label}`
    );
  const more =
    holds.length > MAX_NAMED_HOLDS
      ? ` and ${holds.length - MAX_NAMED_HOLDS} more`
      : "";
  return `${DAILY_CAP_EXCEEDED}: part of today's total is held by Send as Bundle steps whose signed transactions have not been mined (${named.join("; ")}${more}). They can still be mined, so that value counts until another transaction from the same wallet on the same network uses their nonce (for example a Normal transaction with no value, sent once the bundle step has finished) or the UTC day ends, whichever comes first.`;
}

/**
 * Total native value (LAMPORTS) an org has moved / has in-flight today on
 * Solana, summed across both stores. The Solana twin of `sumOrgValueTodayWei`,
 * with identical staleness and status semantics.
 *
 * Sums the dedicated `value_lamports` columns rather than sharing `value_wei`:
 * the two are different units (1e9 vs 1e18), so one column would add the scales
 * together and understate usage against whichever cap was being checked. Rows
 * belonging to the other chain family contribute NULL, which COALESCE folds to
 * 0, so the two totals never contaminate each other.
 */
export async function sumOrgSolanaValueTodayLamports(
  executor: Executor,
  organizationId: string
): Promise<bigint> {
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);

  const directRows = await executor
    .select({
      totalLamports: sql<string>`COALESCE(SUM(CAST(${directExecutions.valueLamports} AS NUMERIC)), 0)::text`,
    })
    .from(directExecutions)
    .where(
      and(
        eq(directExecutions.organizationId, organizationId),
        ne(directExecutions.status, "failed"),
        gte(directExecutions.createdAt, todayStart),
        sql`(${directExecutions.status} IN ('completed', 'unconfirmed') OR ${directExecutions.createdAt} > now() - interval '${sql.raw(String(STALE_INFLIGHT_MINUTES))} minutes')`
      )
    );

  const ledgerRows = await executor
    .select({
      totalLamports: sql<string>`COALESCE(SUM(CAST(${orgValueReservations.valueLamports} AS NUMERIC)), 0)::text`,
    })
    .from(orgValueReservations)
    .where(
      and(
        eq(orgValueReservations.organizationId, organizationId),
        ne(orgValueReservations.status, "released"),
        gte(orgValueReservations.createdAt, todayStart),
        sql`(${orgValueReservations.status} = 'settled' OR ${orgValueReservations.createdAt} > now() - interval '${sql.raw(String(STALE_INFLIGHT_MINUTES))} minutes')`
      )
    );

  const direct = BigInt(directRows[0]?.totalLamports ?? "0");
  const ledger = BigInt(ledgerRows[0]?.totalLamports ?? "0");
  return direct + ledger;
}

/**
 * USDC (micro-USD) an org has converted to gas today through
 * /api/execute/gas-top-up, read from the `amountMicroUsd` the route writes into
 * each row's input. The swap forwards no native value, so the wei cap never
 * sees it; this is what the route's daily cap is charged against.
 *
 * A finished row counts only when its swap landed or may still land, whatever
 * its status: `output.swapLanded` means the USDC is spent (even if the unwrap
 * did not finish), and `output.swapPending` means the swap was broadcast but is
 * unconfirmed. The output is the run's own record; the reconciler later settles
 * the status from the row's last transaction but never rewrites the output, so
 * status alone would charge a run that only broadcast its approve. A pending
 * swap stops counting once the reconciler marks it failed (reverted or
 * dropped) and keeps counting if it marks it completed.
 *
 * Pending and running rows count for the rest of the UTC day, with no stale
 * cutoff. One run is three sponsored sends, each with a Turnkey status poll and
 * a receipt wait, plus RPC retries, so its worst case outlasts any fixed window;
 * and a process that dies mid-run leaves the row running with nothing to sweep
 * it. Either way the spend may be real, so it keeps counting until midnight
 * rather than freeing its share early.
 */
export async function sumOrgGasTopUpTodayMicroUsd(
  executor: Executor,
  organizationId: string
): Promise<bigint> {
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);

  const rows = await executor
    .select({
      totalMicroUsd: sql<string>`COALESCE(SUM(CAST(${directExecutions.input}->>'amountMicroUsd' AS NUMERIC)), 0)::text`,
    })
    .from(directExecutions)
    .where(
      and(
        eq(directExecutions.organizationId, organizationId),
        eq(directExecutions.type, "gas-top-up"),
        gte(directExecutions.createdAt, todayStart),
        sql`(${directExecutions.status} IN ('pending', 'running') OR ${directExecutions.output}->>'swapLanded' = 'true' OR (${directExecutions.status} IN ('completed', 'unconfirmed') AND ${directExecutions.output}->>'swapPending' = 'true'))`
      )
    );

  return BigInt(rows[0]?.totalMicroUsd ?? "0");
}

/**
 * A stablecoin amount charged against its own daily total, for a route whose
 * spend the native caps cannot see (gas top-up: USDC in, no native value out).
 */
export type StablecoinDailyLimit = {
  amountMicroUsd: bigint;
  capMicroUsd: bigint;
  sumTodayMicroUsd: (
    executor: Executor,
    organizationId: string
  ) => Promise<bigint>;
  label: string;
};

/** The gas top-up's daily limit for one request of `amountMicroUsd`. */
export function gasTopUpDailyLimit(
  amountMicroUsd: bigint
): StablecoinDailyLimit {
  return {
    amountMicroUsd,
    capMicroUsd: BigInt(getDefaultDailyGasTopUpCapMicroUsd()),
    sumTodayMicroUsd: sumOrgGasTopUpTodayMicroUsd,
    label: "gas top-up",
  };
}

function formatMicroUsd(value: bigint): string {
  return formatUnits(value, 6);
}

/**
 * The refusal reason when `limit.amountMicroUsd` would take the org past the
 * day's limit, or null when it fits. Only authoritative when `executor` is the
 * transaction holding the org's cap row; on the app db it is a cheap early
 * answer that a concurrent request can race.
 */
export async function stablecoinDailyLimitDenial(
  executor: Executor,
  organizationId: string,
  limit: StablecoinDailyLimit
): Promise<string | null> {
  const used = await limit.sumTodayMicroUsd(executor, organizationId);
  if (used + limit.amountMicroUsd <= limit.capMicroUsd) {
    return null;
  }
  logSecurityEvent("stablecoin_daily_cap_blocked", {
    organizationId,
    surface: limit.label,
    usedMicroUsd: used.toString(),
    requestedMicroUsd: limit.amountMicroUsd.toString(),
    capMicroUsd: limit.capMicroUsd.toString(),
  });
  return `Daily ${limit.label} limit exceeded: ${formatMicroUsd(used)} USD used today, ${formatMicroUsd(limit.amountMicroUsd)} USD requested, limit ${formatMicroUsd(limit.capMicroUsd)} USD`;
}

/**
 * The org's total value moved today (wei) across both stores, for read-only
 * surfaces (the dashboard gauge). Uses the app db, not a transaction.
 */
export function getOrgValueUsedTodayWei(
  organizationId: string
): Promise<bigint> {
  return sumOrgValueTodayWei(db, organizationId);
}

export type LockedSpendCap = {
  dailyValueCapWei: string | null;
  dailySolanaValueCapLamports: string | null;
  // True when this transaction had to create the row because the org had never
  // had one. Only ever true once per org; afterwards an unset cap reports
  // `cap_unset_for_chain_family` instead.
  created: boolean;
};

/**
 * Take the org's spend-cap row for the rest of the transaction, creating it if
 * it does not exist, and return the configured caps.
 *
 * `SELECT ... FOR UPDATE` locks nothing when the row is absent, and an org with
 * no row is exactly the population the platform default was written for. Without
 * a row to lock, concurrent callers would all read a zero day-total and each
 * reserve the full default, overshooting it by however many requests are in
 * flight -- the TOCTOU the cap exists to close, reopened for every organization
 * that has never configured one. Creating the row on first use gives every
 * later caller something to serialize on.
 *
 * The row is written with both cap columns NULL. That still means "no cap
 * configured" and still resolves to the platform default at read time, so this
 * is a lock anchor and not a frozen copy of today's default: changing the
 * default still moves the ceiling for these organizations.
 */
export async function lockOrgSpendCapRow(
  executor: Executor,
  organizationId: string
): Promise<LockedSpendCap> {
  const selectForUpdate = () =>
    executor
      .select({
        dailyValueCapWei: organizationSpendCaps.dailyValueCapWei,
        dailySolanaValueCapLamports:
          organizationSpendCaps.dailySolanaValueCapLamports,
      })
      .from(organizationSpendCaps)
      .where(eq(organizationSpendCaps.organizationId, organizationId))
      .for("update")
      .limit(1);

  const existing = await selectForUpdate();
  if (existing[0]) {
    return {
      dailyValueCapWei: existing[0].dailyValueCapWei ?? null,
      dailySolanaValueCapLamports:
        existing[0].dailySolanaValueCapLamports ?? null,
      created: false,
    };
  }

  // A concurrent inserter blocks here on the unique index until it commits, so
  // the re-read below either finds its row and locks it, or finds ours.
  //
  // `returning` is what distinguishes the two. onConflictDoNothing yields a row
  // only when the insert actually happened, so an empty result means a
  // concurrent transaction won the race and the row was already there.
  // Reporting `created: true` unconditionally made the caller's telemetry
  // attribute that case to "no_cap_row", which reads as "this org has never
  // configured a cap" when the truth is only that this transaction lost a race.
  const inserted = await executor
    .insert(organizationSpendCaps)
    .values({ organizationId })
    .onConflictDoNothing({ target: organizationSpendCaps.organizationId })
    .returning({ organizationId: organizationSpendCaps.organizationId });

  const locked = await selectForUpdate();
  return {
    dailyValueCapWei: locked[0]?.dailyValueCapWei ?? null,
    dailySolanaValueCapLamports: locked[0]?.dailySolanaValueCapLamports ?? null,
    created: inserted.length > 0,
  };
}

export type ReserveResult =
  | { allowed: true; reservationId: string }
  | { allowed: false; reason: string };

/** Where a bundle was recorded: pending_transactions' key. */
export type BundleKey = {
  chainId: number;
  walletAddress: string;
  nonce: number;
};

/**
 * The reservation a run records where it signs. A replay's reused one (reusedAt)
 * is never released or moved: `at` gives it only at its own key for a value not
 * above it, else a fresh, cap-checked one, which the run then ends.
 */
export type ValueLease = {
  readonly reusedAt?: BundleKey;
  at: (key: BundleKey) => Promise<ReserveResult>;
};

type ReserveParams = {
  organizationId: string;
  // Native value being moved, in wei.
  valueWei: string;
  // Origin of the execution, for audit only.
  source?: string;
  // Correlation id; a bundle step's (bundleStepRef) also matches its landing.
  ref?: string;
  // A bundle step: a replay reuses its earlier attempt's linked reservation.
  reuseLinked?: boolean;
};

/**
 * Atomically check the org's daily value cap and reserve `valueWei` against it,
 * recording into the value ledger. Shared by the value-moving paths that are not
 * the direct-execution API (workflow steps, protocol writes) so the cap cannot
 * be bypassed by using a different entrance.
 *
 * `lockOrgSpendCapRow` takes the cap row for the transaction, creating it first
 * if the org has none, so the lock exists even for an org that never configured
 * a cap; it is the same row the direct routes lock, so direct + workflow
 * reservations serialize together. The day's value across BOTH stores is then
 * summed, the request is denied if it would push the total over the cap, and
 * otherwise a `reserved` ledger row is inserted so concurrent callers see it
 * (closing the TOCTOU). An org that has not set a cap gets the platform default
 * rather than unlimited spending, so a workflow run cannot be used as the
 * unbounded entrance to the same wallet the direct API caps.
 */
export async function reserveOrgValue(
  params: ReserveParams
): Promise<ReserveResult> {
  return await db.transaction(async (tx) => {
    if (await isOrgHalted(tx, params.organizationId)) {
      logSecurityEvent("org_circuit_breaker_blocked", {
        organizationId: params.organizationId,
        surface: params.source ?? "value-ledger",
        chainFamily: "evm",
        reserved: params.valueWei,
      });
      return { allowed: false, reason: ORG_HALTED_REASON } as const;
    }

    const cap = await lockOrgSpendCapRow(tx, params.organizationId);

    const usingDefault = cap.dailyValueCapWei === null;
    const effectiveCap = cap.dailyValueCapWei ?? getDefaultDailyValueCapWei();

    const totalWei = await sumOrgValueTodayWei(tx, params.organizationId);
    const reservedWei = BigInt(params.valueWei);
    const dailyCap = BigInt(effectiveCap);
    const exceeded = totalWei + reservedWei > dailyCap;

    if (usingDefault && reservedWei > BigInt(0)) {
      logSecurityEvent("spend_cap_default_applied", {
        organizationId: params.organizationId,
        surface: params.source ?? "value-ledger",
        chainFamily: "evm",
        reason: cap.created ? "no_cap_row" : "cap_unset_for_chain_family",
        defaultCap: effectiveCap,
        reserved: params.valueWei,
        exceeded,
      });
    }

    if (exceeded) {
      return {
        allowed: false,
        reason: await dailyValueCapRefusal(tx, params.organizationId),
      } as const;
    }

    const [row] = await tx
      .insert(orgValueReservations)
      .values({
        organizationId: params.organizationId,
        valueWei: params.valueWei,
        status: "reserved",
        source: params.source ?? null,
        ref: params.ref ?? null,
      })
      .returning({ id: orgValueReservations.id });

    return { allowed: true, reservationId: row.id } as const;
  });
}

type ReserveSolanaParams = {
  organizationId: string;
  // Native value being moved, in lamports.
  valueLamports: string;
  source?: string;
  ref?: string;
};

/**
 * Atomically check the org's daily Solana value cap and reserve `valueLamports`
 * against it, recording into the value ledger. Workflow twin of the lamports
 * branch in checkAndReserveExecution.
 */
export async function reserveOrgSolanaValue(
  params: ReserveSolanaParams
): Promise<ReserveResult> {
  return await db.transaction(async (tx) => {
    if (await isOrgHalted(tx, params.organizationId)) {
      logSecurityEvent("org_circuit_breaker_blocked", {
        organizationId: params.organizationId,
        surface: params.source ?? "value-ledger",
        chainFamily: "solana",
        reserved: params.valueLamports,
      });
      return { allowed: false, reason: ORG_HALTED_REASON } as const;
    }

    const cap = await lockOrgSpendCapRow(tx, params.organizationId);

    const usingDefault = cap.dailySolanaValueCapLamports === null;
    const effectiveCap =
      cap.dailySolanaValueCapLamports ??
      getDefaultDailySolanaValueCapLamports();

    const totalLamports = await sumOrgSolanaValueTodayLamports(
      tx,
      params.organizationId
    );
    const reservedLamports = BigInt(params.valueLamports);
    const dailyCap = BigInt(effectiveCap);
    const exceeded = totalLamports + reservedLamports > dailyCap;

    if (usingDefault && reservedLamports > BigInt(0)) {
      logSecurityEvent("spend_cap_default_applied", {
        organizationId: params.organizationId,
        surface: params.source ?? "value-ledger",
        chainFamily: "solana",
        reason: cap.created ? "no_cap_row" : "cap_unset_for_chain_family",
        defaultCap: effectiveCap,
        reserved: params.valueLamports,
        exceeded,
      });
    }

    if (exceeded) {
      return {
        allowed: false,
        reason: "Daily Solana spending cap exceeded",
      } as const;
    }

    const [row] = await tx
      .insert(orgValueReservations)
      .values({
        organizationId: params.organizationId,
        valueWei: "0",
        valueLamports: params.valueLamports,
        status: "reserved",
        source: params.source ?? null,
        ref: params.ref ?? null,
      })
      .returning({ id: orgValueReservations.id });

    return { allowed: true, reservationId: row.id } as const;
  });
}

/** Mark a reservation as settled (broadcast succeeded); it counts all day. A released one stays released. */
export async function settleReservation(reservationId: string): Promise<void> {
  if (!reservationId) {
    return;
  }
  await db
    .update(orgValueReservations)
    .set({ status: "settled", updatedAt: new Date() })
    .where(
      and(
        eq(orgValueReservations.id, reservationId),
        ne(orgValueReservations.status, "released")
      )
    );
}

/**
 * Hold a reservation: a bundle step's miss whose signed transactions can
 * still be mined. Its recorded nonce decides whether it counts (linkedRowCounts).
 * A released one stays released.
 */
export async function holdReservation(reservationId: string): Promise<void> {
  if (!reservationId) {
    return;
  }
  await db
    .update(orgValueReservations)
    .set({ status: "held", updatedAt: new Date() })
    .where(
      and(
        eq(orgValueReservations.id, reservationId),
        ne(orgValueReservations.status, "released")
      )
    );
}

/** Release a reservation (denied or failed); it drops out of the cap SUM. */
export async function releaseReservation(reservationId: string): Promise<void> {
  if (!reservationId) {
    return;
  }
  await db
    .update(orgValueReservations)
    .set({ status: "released", updatedAt: new Date() })
    .where(eq(orgValueReservations.id, reservationId));
}

/** How a result ends its reservation: settled, released, or held (see holdReservation). */
export type ReservationEnd = "settle" | "release" | "hold";

const endBySuccess = (result: { success: boolean }): ReservationEnd =>
  result.success ? "settle" : "release";

/** A replay's reused reservation: where it is recorded and its value. */
type Reused = { key: BundleKey; valueWei: bigint };

/**
 * A bundle step's replay (a crash retry): the newest reservation of its step
 * from today whose recorded row is still the step's own (its current send, or
 * mined with its hash) is reused instead of charging again, whatever the value;
 * the lease decides when signing. Undefined when there is none: the caller
 * reserves through the cap.
 */
async function linkedStepReservation(
  params: ReserveParams
): Promise<
  | { allowed: true; reservationId: string; reused: Reused }
  | { allowed: false; reason: string }
  | undefined
> {
  if (!(params.reuseLinked && params.ref)) {
    return;
  }
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  const reservations = orgValueReservations;
  const [linked] = await db
    .select({
      id: reservations.id,
      chainId: reservations.bundleChainId,
      walletAddress: reservations.bundleWalletAddress,
      nonce: reservations.bundleNonce,
      valueWei: reservations.valueWei,
    })
    .from(reservations)
    .innerJoin(
      pendingTransactions,
      and(
        eq(pendingTransactions.walletAddress, reservations.bundleWalletAddress),
        eq(pendingTransactions.chainId, reservations.bundleChainId),
        eq(pendingTransactions.nonce, reservations.bundleNonce)
      )
    )
    .where(
      and(
        eq(reservations.organizationId, params.organizationId),
        eq(reservations.ref, params.ref),
        ne(reservations.status, "released"),
        gte(reservations.createdAt, todayStart),
        isNotNull(reservations.bundleNonce),
        linkedRowCounts,
        or(eq(pendingTransactions.status, "confirmed"), currentSendIsStep)
      )
    )
    .orderBy(desc(reservations.createdAt))
    .limit(1);
  if (
    !(linked?.chainId != null && linked.walletAddress && linked.nonce != null)
  ) {
    return;
  }
  // A replay may sign again, so a halted org is still refused.
  if (await isOrgHalted(db, params.organizationId)) {
    logSecurityEvent("org_circuit_breaker_blocked", {
      organizationId: params.organizationId,
      surface: params.source ?? "value-ledger",
      chainFamily: "evm",
      reserved: params.valueWei,
    });
    return { allowed: false, reason: ORG_HALTED_REASON };
  }
  return {
    allowed: true,
    reservationId: linked.id,
    reused: {
      key: {
        chainId: linked.chainId,
        walletAddress: linked.walletAddress,
        nonce: linked.nonce,
      },
      valueWei: BigInt(linked.valueWei),
    },
  };
}

const sameKey = (a: BundleKey, b: BundleKey): boolean =>
  a.chainId === b.chainId &&
  a.nonce === b.nonce &&
  a.walletAddress.toLowerCase() === b.walletAddress.toLowerCase();

/**
 * The run's lease, and the reservation the run ends: its own, or the fresh one a
 * reused lease took (signing at another key, or with a larger value). Undefined
 * while only a reused one is held: it is settled or held, never released.
 */
function leaseOf(
  reservation: { reservationId: string; reused?: Reused },
  params: ReserveParams
): { lease: ValueLease; ending: () => string | undefined } {
  const { reused } = reservation;
  let own = reused ? undefined : reservation.reservationId;
  const lease: ValueLease = {
    ...(reused && { reusedAt: reused.key }),
    at: async (key) => {
      if (own) {
        return { allowed: true, reservationId: own };
      }
      if (
        reused &&
        sameKey(reused.key, key) &&
        BigInt(params.valueWei) <= reused.valueWei
      ) {
        return { allowed: true, reservationId: reservation.reservationId };
      }
      const fresh = await reserveOrgValue(params);
      if (fresh.allowed) {
        own = fresh.reservationId;
      }
      return fresh;
    },
  };
  return { lease, ending: () => own };
}

/**
 * Wrap a value-moving execution so it is charged against the org's daily cap.
 * Reserves `valueWei` before running `run` (which gets the reservation's lease),
 * then settles on a successful result or releases on a failed result or a
 * thrown error. A replay's reused reservation is only ever settled or held. A
 * zero value skips the cap. `ends` overrides how a result ends its reservation.
 * Returns the run result, or a cap-exceeded failure without running.
 */
export async function withValueCap<T extends { success: boolean }>(
  params: ReserveParams,
  run: (lease?: ValueLease) => Promise<T>,
  ends: (result: T) => ReservationEnd = endBySuccess
): Promise<T | { success: false; error: string }> {
  if (params.valueWei === "0" || BigInt(params.valueWei) <= BigInt(0)) {
    return await run();
  }

  const reservation =
    (await linkedStepReservation(params)) ?? (await reserveOrgValue(params));
  if (!reservation.allowed) {
    return { success: false, error: reservation.reason };
  }
  // ending() stays undefined for a reused lease until lease.at() takes a fresh reservation.
  const { lease, ending } = leaseOf(reservation, params);

  let result: T;
  try {
    result = await run(lease);
  } catch (error) {
    const own = ending();
    if (own) {
      await releaseReservation(own);
    }
    throw error;
  }

  const own = ending();
  const end = ends(result);
  if (end === "settle") {
    await settleReservation(own ?? reservation.reservationId);
  } else if (end === "hold") {
    await holdReservation(own ?? reservation.reservationId);
  } else if (own) {
    await releaseReservation(own);
  }
  return result;
}

/**
 * Wrap a Solana value-moving execution so it is charged against the org's
 * daily Solana cap. Mirrors withValueCap for lamports.
 */
export async function withSolanaValueCap<T extends { success: boolean }>(
  params: ReserveSolanaParams,
  run: () => Promise<T>
): Promise<T | { success: false; error: string }> {
  if (
    params.valueLamports === "0" ||
    BigInt(params.valueLamports) <= BigInt(0)
  ) {
    return await run();
  }

  const reservation = await reserveOrgSolanaValue(params);
  if (!reservation.allowed) {
    return { success: false, error: reservation.reason };
  }

  let result: T;
  try {
    result = await run();
  } catch (error) {
    await releaseReservation(reservation.reservationId);
    throw error;
  }

  if (result.success) {
    await settleReservation(reservation.reservationId);
  } else {
    await releaseReservation(reservation.reservationId);
  }
  return result;
}

type StepValueCapArgs = {
  // The workflow's owning org (the credential authority). Absent for
  // org-less workflows -> no org cap applies, so the run is not charged.
  organizationId?: string;
  // Step function name (e.g. transferFundsStep) for chain-aware parsing.
  stepFunction: string;
  // Step config fields used to derive reserved native value.
  config: Record<string, unknown>;
  // Correlation id for audit; the workflow execution id when available.
  executionId?: string;
  source?: string;
  // True when a direct-execution route already reserved this execution's value
  // (see StepContext.valueCapReserved); the step must not reserve again.
  valueCapReserved?: boolean;
  // A Send as Bundle step: its reservation is keyed by step (bundleStepRef).
  bundleStep?: { nodeId: string } & BundleStepPosition;
};

/** How an EVM result ends its reservation; default: settled on success. */
type Ends<T> = (result: T) => ReservationEnd;

/**
 * Charge a workflow/protocol step's native value against the org's daily cap.
 * Routes Solana steps to the lamports cap and EVM steps to the wei cap via
 * parseNodeNativeValueWei. Direct-execution API routes reserve via
 * checkAndReserveExecution instead.
 */
export function withStepValueCap<T extends { success: boolean }>(
  args: StepValueCapArgs,
  run: (lease?: ValueLease) => Promise<T>,
  ends?: Ends<T>
): Promise<T | { success: false; error: string }> {
  if (args.valueCapReserved || !args.organizationId) {
    return run();
  }

  const parsed = parseNodeNativeValueWei(args.stepFunction, args.config);

  if (!parsed.ok) {
    return Promise.resolve({ success: false, error: parsed.error });
  }

  if (parsed.kind === "solana") {
    if (parsed.valueLamports === "0") {
      return run();
    }
    return withSolanaValueCap(
      {
        organizationId: args.organizationId,
        valueLamports: parsed.valueLamports,
        source: args.source ?? "workflow",
        ref: args.executionId,
      },
      run
    );
  }

  if (parsed.valueWei === "0") {
    return run();
  }

  const { bundleStep, executionId } = args;
  return withValueCap(
    {
      organizationId: args.organizationId,
      valueWei: parsed.valueWei,
      source: args.source ?? "workflow",
      ...(bundleStep && executionId
        ? {
            ref: bundleStepRef({ executionId, ...bundleStep }),
            reuseLinked: true,
          }
        : { ref: args.executionId }),
    },
    run,
    ends
  );
}
