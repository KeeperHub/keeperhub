import "server-only";

import { and, asc, eq, isNull, lt } from "drizzle-orm";
import type { ethers } from "ethers";
import { db } from "@/lib/db";
import { builderBundleTraces } from "@/lib/db/schema";
import { logInfo, logWarn } from "@/lib/logging";
import type { BuilderRpcUrls } from "@/lib/rpc/rpc-config";
import { safeFetch } from "@/lib/safe-fetch";
import { readCappedBody } from "@/lib/web3/capped-body";
import { parseJsonRpcAnswer } from "@/lib/web3/json-rpc-answer";
import { type BuilderEndpoint, loadChainBuilders } from "./builders";
import { scrubBuilderError, sendBundle } from "./client";

// Builders whose bundle status can be read back, by chain-config label.
const BUNDLE_STATS_URLS: Readonly<Record<string, string>> = {
  titan: "https://stats.titanbuilder.xyz",
};
const STATS_METHODS: Readonly<Record<string, string>> = {
  titan: "titan_getBundleStats",
};
const BUNDLE_STATUSES = new Set([
  "Received",
  "Invalid",
  "SimulationFail",
  "SimulationPass",
  "IncludedInBlock",
  "Submitted",
]);

// Titan has the trace about 5 minutes after the send.
const TRACE_READY_MS = 5 * 60 * 1000;
export const MAX_TRACE_READS = 6;
const TRACE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const TRACES_PER_SWEEP = 50;
const STATS_TIMEOUT_MS = 5000;
const MAX_STATS_BYTES = 16 * 1024;
const NO_STATUS = "no status after the last read";

/** The step's builders that also get a tracked bundle: in its raw list and readable back. */
export function traceableBundleBuilders(
  available: readonly BuilderEndpoint[],
  rawBuilders: BuilderRpcUrls
): BuilderEndpoint[] {
  return available.filter(
    (builder) =>
      builder.name in BUNDLE_STATS_URLS && builder.name in rawBuilders
  );
}

/** The chain's tracked bundle builders for a next-block send; none when the lookup fails. */
export async function trackedBundleBuildersFor(
  chainId: number,
  rawBuilders: BuilderRpcUrls
): Promise<BuilderEndpoint[]> {
  try {
    return traceableBundleBuilders(
      await loadChainBuilders(chainId),
      rawBuilders
    );
  } catch (error) {
    logWarn("[BundleTrace] Could not load the chain's bundle builders", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return [];
  }
}

/**
 * Send the signed transaction as a one-transaction bundle for the target
 * block and record each bundle hash. Never throws: the raw send decides.
 */
export async function sendTrackedBundles(options: {
  builders: readonly BuilderEndpoint[];
  signedHex: string;
  txHash: string;
  chainId: number;
  targetBlock: number;
  searcher: ethers.Signer;
}): Promise<void> {
  try {
    const answers = await sendBundle({
      builders: options.builders,
      signedTxs: [options.signedHex],
      targetBlock: options.targetBlock,
      searcher: options.searcher,
    });
    const rows: (typeof builderBundleTraces.$inferInsert)[] = [];
    for (const answer of answers) {
      if (answer.bundleHash) {
        rows.push({
          builder: answer.builder,
          bundleHash: answer.bundleHash,
          chainId: options.chainId,
          txHash: options.txHash.toLowerCase(),
          targetBlock: options.targetBlock,
        });
      } else {
        logWarn("[BundleTrace] Builder returned no bundle hash", {
          builder: answer.builder,
          error: answer.error ?? "",
        });
      }
    }
    if (rows.length > 0) {
      await db.insert(builderBundleTraces).values(rows).onConflictDoNothing();
    }
  } catch (error) {
    logWarn("[BundleTrace] Could not send or record the tracked bundle", {
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}

export type BundleStats =
  | { kind: "status"; status: string; error?: string }
  | { kind: "none"; error?: string };

/** Read one bundle's status; "none" when the builder has no usable answer yet. */
export async function readBundleStats(
  builder: string,
  bundleHash: string
): Promise<BundleStats> {
  const url = BUNDLE_STATS_URLS[builder];
  const method = STATS_METHODS[builder];
  if (!(url && method)) {
    return { kind: "none", error: "builder has no status API" };
  }
  let response: Response;
  try {
    response = await safeFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: [{ bundleHash }],
      }),
      redirect: "error",
      signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
      plugin: "bundle-builder",
    });
  } catch {
    return { kind: "none", error: "no answer in time" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "none", error: `HTTP ${response.status}` };
  }
  const text = await readCappedBody(response, MAX_STATS_BYTES);
  const answer = text === undefined ? undefined : parseJsonRpcAnswer(text);
  if (!answer) {
    return { kind: "none", error: "unreadable answer" };
  }
  if (answer.error) {
    const { message } = answer.error;
    return {
      kind: "none",
      error:
        typeof message === "string" && message !== ""
          ? scrubBuilderError(message)
          : "error answer",
    };
  }
  return statsOf(answer.result);
}

function statsOf(result: unknown): BundleStats {
  if (typeof result !== "object" || result === null) {
    return { kind: "none" };
  }
  const { status, error } = result as { status?: unknown; error?: unknown };
  if (typeof status !== "string" || !BUNDLE_STATUSES.has(status)) {
    return { kind: "none", error: "unknown status" };
  }
  return typeof error === "string" && error !== ""
    ? { kind: "status", status, error: scrubBuilderError(error) }
    : { kind: "status", status };
}

export type BundleTraceSweep = { read: number; settled: number };

/** Read back the bundles that are due, within the deadline, and drop old rows. */
export async function sweepBundleTraces(
  now: Date,
  deadlineMs: number,
  read: typeof readBundleStats = readBundleStats
): Promise<BundleTraceSweep> {
  await db
    .delete(builderBundleTraces)
    .where(
      lt(
        builderBundleTraces.sentAt,
        new Date(now.getTime() - TRACE_RETENTION_MS)
      )
    );
  const due = await db
    .select({
      builder: builderBundleTraces.builder,
      bundleHash: builderBundleTraces.bundleHash,
      txHash: builderBundleTraces.txHash,
      targetBlock: builderBundleTraces.targetBlock,
      attempts: builderBundleTraces.attempts,
    })
    .from(builderBundleTraces)
    .where(
      and(
        isNull(builderBundleTraces.checkedAt),
        lt(builderBundleTraces.sentAt, new Date(now.getTime() - TRACE_READY_MS))
      )
    )
    .orderBy(asc(builderBundleTraces.sentAt))
    .limit(TRACES_PER_SWEEP);

  const sweep: BundleTraceSweep = { read: 0, settled: 0 };
  for (const trace of due) {
    if (Date.now() >= deadlineMs) {
      break;
    }
    const stats = await read(trace.builder, trace.bundleHash);
    sweep.read += 1;
    const attempts = trace.attempts + 1;
    const settled = stats.kind === "status" || attempts >= MAX_TRACE_READS;
    const status = stats.kind === "status" ? stats.status : null;
    const error = stats.error ?? (settled && !status ? NO_STATUS : null);
    const updated = await db
      .update(builderBundleTraces)
      .set({
        attempts,
        error,
        ...(settled ? { checkedAt: now, status } : {}),
      })
      .where(
        and(
          eq(builderBundleTraces.builder, trace.builder),
          eq(builderBundleTraces.bundleHash, trace.bundleHash),
          // An overlapping run that read it first wins; this read is dropped.
          eq(builderBundleTraces.attempts, trace.attempts)
        )
      )
      .returning({ attempts: builderBundleTraces.attempts });
    if (settled && updated.length > 0) {
      sweep.settled += 1;
      logInfo("[BundleTrace] Builder bundle status", {
        builder: trace.builder,
        status: status ?? "none",
        error: error ?? "",
        tx_hash: trace.txHash,
        target_block: String(trace.targetBlock),
      });
    }
  }
  return sweep;
}
