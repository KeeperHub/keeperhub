import "server-only";

import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { chains } from "@/lib/db/schema";
import {
  ErrorCategory,
  logInfo,
  logSystemError,
  logSystemWarn,
  logWarn,
} from "@/lib/logging";
import { bundleCapableBuilders } from "@/lib/rpc/rpc-config";
import { safeFetch } from "@/lib/safe-fetch";
import {
  type AlertTransition,
  BUILDER_TAGS,
  COVERAGE_DEADLINE_MS,
  COVERAGE_LOW,
  COVERAGE_READ_TIMEOUT_MS,
  type CoverageSummary,
  planSample,
  rejectSample,
  type SampledBlock,
  sampleBlocks,
  scrubRunError,
  summarizeBlocks,
  tagOnlyOverLimit,
} from "@/lib/web3/bundles/builder-coverage";
import {
  type BuilderCoverageOutcome,
  claimBuilderCoverageRun,
  finishBuilderCoverageRun,
  type StaleAlert,
  takeStaleAlert,
} from "@/lib/web3/bundles/builder-coverage-store";
import { readCappedBody } from "@/lib/web3/capped-body";

export type BuilderCoverageChainStatus = {
  chainId: number;
  status: "ok" | "failed" | "skipped";
};

type CoverageChain = {
  chainId: number;
  name: string;
  primaryRpcUrl: string;
  fallbackRpcUrl: string | null;
  labels: string[];
};

type ReadBlock = SampledBlock & { number: number };

/** Reads one block's fee recipient and extraData; "finalized" for the window's end. Throws on a failed read. */
export type BlockReader = (block: number | "finalized") => Promise<ReadBlock>;

const QUANTITY = /^0x[0-9a-fA-F]+$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EXTRA_DATA = /^0x([0-9a-fA-F]{2}){0,256}$/;
// A full block of transaction hashes is about 200 KB at a 60M gas limit.
const MAX_BODY_BYTES = 512 * 1024;
/** A finalized block older than this means the chain is not finalizing or the node is stuck: the read fails. */
const FINALIZED_MAX_AGE_MS = 60 * 60 * 1000;
/** A finalized block dated further ahead than this is not believed either. */
const FINALIZED_MAX_AHEAD_MS = 5 * 60 * 1000;

/** A hex quantity as a safe integer, else undefined. */
function quantity(raw: unknown): number | undefined {
  if (!(typeof raw === "string" && QUANTITY.test(raw))) {
    return;
  }
  const value = Number.parseInt(raw.slice(2), 16);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** The block when every field has the expected form, else undefined (a failed read). */
function parseBlock(
  raw: unknown
): (ReadBlock & { timestamp?: number }) | undefined {
  const block = raw as {
    number?: unknown;
    miner?: unknown;
    extraData?: unknown;
    timestamp?: unknown;
  } | null;
  const { miner, extraData } = block ?? {};
  const number = quantity(block?.number);
  if (
    !(
      number !== undefined &&
      typeof miner === "string" &&
      ADDRESS.test(miner) &&
      typeof extraData === "string" &&
      EXTRA_DATA.test(extraData)
    )
  ) {
    return;
  }
  return { number, miner, extraData, timestamp: quantity(block?.timestamp) };
}

/**
 * One eth_getBlockByNumber call, cut at COVERAGE_READ_TIMEOUT_MS; throws on any fault, on
 * another block than asked for, or on a finalized block over an hour old or 5 minutes ahead.
 */
async function readRpcBlock(
  url: string,
  request: number | "finalized",
  now: () => number
): Promise<ReadBlock> {
  const tag = request === "finalized" ? request : `0x${request.toString(16)}`;
  const signal = AbortSignal.timeout(COVERAGE_READ_TIMEOUT_MS);
  const response = await safeFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getBlockByNumber",
      params: [tag, false],
    }),
    redirect: "error",
    plugin: "rpc-evm",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status} for block ${tag}`);
  }
  const text = await readCappedBody(response, MAX_BODY_BYTES);
  if (text === undefined) {
    if (signal.aborted) {
      const timeout = new Error(`timed out reading the body for block ${tag}`);
      timeout.name = "TimeoutError";
      throw timeout;
    }
    throw new Error(`response over 512 KB or unreadable for block ${tag}`);
  }
  let body: { result?: unknown; error?: { message?: unknown } } | null;
  try {
    body = JSON.parse(text);
  } catch {
    // The body text stays out of the stored error.
    throw new Error(`invalid JSON for block ${tag}`);
  }
  if (body?.error) {
    const message = body.error.message;
    throw new Error(
      `RPC error for block ${tag}: ${typeof message === "string" ? message : "unknown"}`
    );
  }
  const block = parseBlock(body?.result);
  if (!block) {
    throw new Error(`no valid block ${tag}`);
  }
  const { timestamp, ...read } = block;
  if (request !== "finalized") {
    if (read.number !== request) {
      throw new Error(`asked for block ${tag}, got ${read.number}`);
    }
  } else if (timestamp === undefined) {
    throw new Error(`no timestamp on finalized block ${read.number}`);
  } else if (timestamp * 1000 < now() - FINALIZED_MAX_AGE_MS) {
    throw new Error(
      `finalized block ${read.number} is over an hour old (chain not finalizing, or the node is stuck)`
    );
  } else if (timestamp * 1000 > now() + FINALIZED_MAX_AHEAD_MS) {
    throw new Error(
      `finalized block ${read.number} is dated over 5 minutes ahead`
    );
  }
  return read;
}

/** The chain's default RPC URLs, primary first. */
function rpcUrls(chain: CoverageChain): string[] {
  return [chain.primaryRpcUrl, chain.fallbackRpcUrl].filter(
    (url): url is string => Boolean(url)
  );
}

/**
 * A reader of its own on the chain's default RPCs, so the shared provider managers'
 * failover state, metrics and alerts never move. Each read starts on the URL that last
 * answered; a URL that fails hands the start to the next one.
 */
export function chainBlockReader(
  chain: CoverageChain,
  now: () => number = () => Date.now()
): BlockReader {
  const urls = rpcUrls(chain);
  let preferred = 0;
  return async (block) => {
    const first = preferred;
    let lastError: unknown = new Error("no RPC URL");
    for (let attempt = 0; attempt < urls.length; attempt++) {
      const index = (first + attempt) % urls.length;
      try {
        const read = await readRpcBlock(urls[index], block, now);
        preferred = index;
        return read;
      } catch (error) {
        lastError = error;
        if (preferred === index) {
          preferred = (index + 1) % urls.length;
        }
      }
    }
    throw lastError;
  };
}

async function loadCoverageChains(): Promise<CoverageChain[]> {
  const rows = await db
    .select({
      chainId: chains.chainId,
      name: chains.name,
      primaryRpcUrl: chains.defaultPrimaryRpc,
      fallbackRpcUrl: chains.defaultFallbackRpc,
      builderRpcUrls: chains.builderRpcUrls,
    })
    .from(chains)
    .where(eq(chains.isEnabled, true));
  return rows
    .map((row) => ({
      chainId: row.chainId,
      name: row.name,
      primaryRpcUrl: row.primaryRpcUrl,
      fallbackRpcUrl: row.fallbackRpcUrl,
      labels: bundleCapableBuilders(row.builderRpcUrls).map(
        (builder) => builder.label
      ),
    }))
    .filter(
      (chain) =>
        chain.labels.length > 0 && Object.hasOwn(BUILDER_TAGS, chain.chainId)
    );
}

/** Measures one chain; never throws for an RPC fault, only reports it. */
export async function measureChain(
  chain: CoverageChain,
  readBlock: BlockReader,
  now: () => number
): Promise<BuilderCoverageOutcome> {
  const urls = rpcUrls(chain);
  // The deadline counts the finalized read too.
  const stopAt = now() + COVERAGE_DEADLINE_MS;
  let toBlock: number;
  try {
    toBlock = (await readBlock("finalized")).number;
  } catch (error) {
    return {
      status: "failed",
      error: `finalized block: ${scrubRunError(error, urls)}`,
    };
  }
  const blocks = planSample(toBlock);
  const sample = await sampleBlocks({
    blocks,
    readBlock,
    now,
    deadlineMs: stopAt - now(),
  });
  const reason = rejectSample(sample);
  if (reason) {
    const cause =
      sample.firstError === undefined
        ? ""
        : `; first error: ${scrubRunError(sample.firstError, urls)}`;
    return { status: "failed", error: `${reason}${cause}` };
  }
  const signatures = Object.hasOwn(BUILDER_TAGS, chain.chainId)
    ? BUILDER_TAGS[chain.chainId]
    : {};
  const summary = summarizeBlocks(signatures, chain.labels, sample.blocks);
  if (summary.unmappedLabels.length > 0) {
    logWarn(
      `[BuilderCoverage] No measurable builder for ${summary.unmappedLabels.join(", ")} on ${chain.name}`,
      { chain_id: String(chain.chainId) }
    );
  }
  return {
    status: "ok",
    fromBlock: blocks.at(-1) ?? toBlock,
    toBlock,
    summary,
  };
}

// Two decimals at most, so 0.7495 reads 74.95%, never 75%.
function percent(value: number): string {
  return `${Math.round(value * 10_000) / 100}%`;
}

/** Which low condition the run meets: low coverage, a tag-only builder, or both. */
function lowReasons(summary: CoverageSummary): string {
  const reasons: string[] = [];
  if (summary.coverage < COVERAGE_LOW) {
    reasons.push(`listed builders built ${percent(summary.coverage)}`);
  }
  for (const [builder, count] of tagOnlyOverLimit(summary)) {
    reasons.push(
      `${JSON.stringify(builder)} tag on ${count} blocks with an unknown fee recipient`
    );
  }
  return reasons.join("; ");
}

// Tags are block extraData, which any proposer or builder sets: quoted and labelled, hosts removed.
function lowCoverageDetail(summary: CoverageSummary): string {
  const top = summary.topUnattributed
    .slice(0, 5)
    .map((entry) => `${JSON.stringify(entry.tag)} ${entry.count}`)
    .join(", ");
  const tagOnly = Object.entries(summary.tagOnly)
    .map(([builder, count]) => `${builder} ${count}`)
    .join(", ");
  return `top unattributed (untrusted extraData text): ${top || "none"}; tag-only (a tag anyone can copy): ${tagOnly || "none"}`;
}

/** The stale-shares alert: the newest good measurement, or none since the first run, is over 2 days old. */
export function reportStaleMeasurement(
  chain: Pick<CoverageChain, "chainId" | "name">,
  alert: StaleAlert
): void {
  const { measuredAt, firstRunAt } = alert;
  const [title, detail] = measuredAt
    ? [
        `Block shares on ${chain.name} are over 2 days old`,
        `the newest good block-share measurement is from ${measuredAt.toISOString()}, over 2 days ago`,
      ]
    : [
        `Block shares on ${chain.name} were never measured`,
        `no good block-share measurement since the first run at ${firstRunAt.toISOString()}, over 2 days ago`,
      ];
  logSystemError(
    ErrorCategory.NETWORK_RPC,
    `[BuilderCoverage] ${title}`,
    new Error(`${chain.name}: ${detail}`),
    { chain_id: String(chain.chainId) }
  );
}

/** Sends the alert for each state change this run made; at most one of each. */
export function reportTransition(
  chain: Pick<CoverageChain, "chainId" | "name">,
  outcome: BuilderCoverageOutcome,
  transition: AlertTransition
): void {
  const labels = { chain_id: String(chain.chainId) };
  if (transition.run === "failed" && outcome.status === "failed") {
    logSystemError(
      ErrorCategory.NETWORK_RPC,
      `[BuilderCoverage] Block share run failed on ${chain.name}`,
      new Error(`${chain.name}: ${outcome.error}`),
      labels
    );
  } else if (transition.run === "recovered") {
    logInfo(
      `[BuilderCoverage] Block share runs recovered on ${chain.name}`,
      labels
    );
  }
  if (outcome.status !== "ok") {
    return;
  }
  const { summary, fromBlock, toBlock } = outcome;
  if (transition.coverage === "low") {
    const detail = `Low builder coverage on ${chain.name}, sampled blocks ${fromBlock}-${toBlock}: ${lowReasons(summary)}; ${lowCoverageDetail(summary)}`;
    logSystemWarn(
      ErrorCategory.EXTERNAL_SERVICE,
      `[BuilderCoverage] ${detail}`,
      new Error(detail),
      labels
    );
  } else if (transition.coverage === "recovered") {
    logInfo(
      `[BuilderCoverage] Listed builders are back to ${percent(summary.coverage)} of sampled blocks on ${chain.name}`,
      labels
    );
  }
}

/**
 * The daily run over each chain with bundle builders and known tags, claimed once a day.
 * Measures and alerts only; it never changes which builders a chain lists.
 */
export async function runBuilderCoverage(
  options: {
    now?: () => number;
    readerFor?: (chain: CoverageChain) => BlockReader;
  } = {}
): Promise<BuilderCoverageChainStatus[]> {
  const now = options.now ?? Date.now;
  const readerFor =
    options.readerFor ?? ((chain) => chainBlockReader(chain, now));
  const results: BuilderCoverageChainStatus[] = [];
  for (const chain of await loadCoverageChains()) {
    const claim = await claimBuilderCoverageRun(chain.chainId, new Date(now()));
    if (!claim.claimed) {
      results.push({ chainId: chain.chainId, status: "skipped" });
      continue;
    }
    if (claim.crashed) {
      const { error, transition } = claim.crashed;
      reportTransition(chain, { status: "failed", error }, transition);
    }
    const outcome = await measureChain(chain, readerFor(chain), now);
    const transition = await finishBuilderCoverageRun(
      chain.chainId,
      outcome,
      new Date(now())
    );
    reportTransition(chain, outcome, transition);
    if (outcome.status === "failed") {
      const stale = await takeStaleAlert(chain.chainId, new Date(now()));
      if (stale) {
        reportStaleMeasurement(chain, stale);
      }
    }
    results.push({ chainId: chain.chainId, status: outcome.status });
  }
  return results;
}
