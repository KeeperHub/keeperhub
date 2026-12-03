import { and, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { workflowHistory } from "@/lib/db/schema";
import {
  hashWorkflowDefinition,
  legacyHashWorkflowDefinition,
} from "@/lib/workflow/content-hash";

type VersionEntry = { hash: string; version: number; createdAt: Date };
type Run = { executedWorkflowHash: string | null; startedAt?: Date | null };

// The newest version at the run's start, plus two before it for a save racing the run.
const SNAPSHOTS_PER_RUN = 3;
// A history row can be stamped a moment after the run that used it started.
const CLOCK_SKEW_MS = 5000;

type Candidate = { version: number; createdAt: Date | null };
type HashPair = { current: string; legacy: string; createdAt: Date };

// Snapshots are immutable, so a row's hashes never change; this saves rehashing on every poll.
const HASH_CACHE_LIMIT = 1000;
// Keyed by workflow id and version, which are unique per history row.
const hashCache = new Map<string, HashPair>();
// Deliberate bound: if a page of runs spans more saves, older runs fall back to older candidates or no version.
const WINDOW_LIMIT = 500;

function cacheHashes(key: string, pair: HashPair): void {
  hashCache.delete(key);
  hashCache.set(key, pair);
  if (hashCache.size > HASH_CACHE_LIMIT) {
    const oldest = hashCache.keys().next().value;
    if (oldest !== undefined) {
      hashCache.delete(oldest);
    }
  }
}

/** Candidate versions for a page of runs: one or two index-only reads, never one per run. */
async function windowCandidates(
  workflowId: string,
  minCutoff: Date,
  maxCutoff: Date
): Promise<Candidate[]> {
  const base = await db
    .select({ version: workflowHistory.version })
    .from(workflowHistory)
    .where(
      and(
        eq(workflowHistory.workflowId, workflowId),
        lte(workflowHistory.createdAt, minCutoff)
      )
    )
    .orderBy(desc(workflowHistory.version))
    .limit(SNAPSHOTS_PER_RUN);
  // Created at or before every cutoff, so no per-run date check is needed for these.
  const candidates: Candidate[] = base.map((row) => ({
    version: row.version,
    createdAt: null,
  }));
  if (maxCutoff.getTime() === minCutoff.getTime()) {
    return candidates;
  }
  const inRange = await db
    .select({
      version: workflowHistory.version,
      createdAt: workflowHistory.createdAt,
    })
    .from(workflowHistory)
    .where(
      and(
        eq(workflowHistory.workflowId, workflowId),
        gt(workflowHistory.createdAt, minCutoff),
        lte(workflowHistory.createdAt, maxCutoff)
      )
    )
    .orderBy(desc(workflowHistory.version))
    .limit(WINDOW_LIMIT);
  return [...candidates, ...inRange];
}

/** The newest versions created at or before a run's start (plus skew). */
function candidatesForRun(all: Candidate[], startedAt: Date): Candidate[] {
  const cutoff = startedAt.getTime() + CLOCK_SKEW_MS;
  return all
    .filter((c) => c.createdAt === null || c.createdAt.getTime() <= cutoff)
    .sort((a, b) => b.version - a.version)
    .slice(0, SNAPSHOTS_PER_RUN);
}

/** Hash every distinct version once, reading only the snapshots not already cached. */
async function hashVersions(
  workflowId: string,
  versions: number[]
): Promise<Map<number, HashPair>> {
  const pairs = new Map<number, HashPair>();
  const missing: number[] = [];
  for (const version of versions) {
    const key = `${workflowId}:${version}`;
    const cached = hashCache.get(key);
    if (cached) {
      cacheHashes(key, cached);
      pairs.set(version, cached);
    } else {
      missing.push(version);
    }
  }
  if (missing.length === 0) {
    return pairs;
  }
  const rows = await db
    .select({
      version: workflowHistory.version,
      createdAt: workflowHistory.createdAt,
      nodes: sql<unknown>`${workflowHistory.snapshot}->'nodes'`,
      edges: sql<unknown>`${workflowHistory.snapshot}->'edges'`,
    })
    .from(workflowHistory)
    .where(
      and(
        eq(workflowHistory.workflowId, workflowId),
        inArray(workflowHistory.version, missing)
      )
    )
    // Cache insertion order drives eviction, so read in version order, not heap order.
    .orderBy(workflowHistory.version);
  for (const row of rows) {
    const pair = {
      current: hashWorkflowDefinition(row.nodes, row.edges),
      legacy: legacyHashWorkflowDefinition(row.nodes, row.edges),
      createdAt: row.createdAt,
    };
    cacheHashes(`${workflowId}:${row.version}`, pair);
    pairs.set(row.version, pair);
  }
  return pairs;
}

/** Entries for runs whose hash joined no content_hash, found by rehashing the snapshots around their start. */
async function entriesFromSnapshots(
  workflowId: string,
  runs: Run[],
  unmatched: Set<string>
): Promise<VersionEntry[]> {
  const pending: { hash: string; startedAt: Date }[] = [];
  for (const run of runs) {
    const hash = run.executedWorkflowHash;
    if (hash && run.startedAt && unmatched.has(hash)) {
      pending.push({ hash, startedAt: run.startedAt });
    }
  }
  if (pending.length === 0) {
    return [];
  }
  const starts = pending.map((p) => p.startedAt.getTime());
  const all = await windowCandidates(
    workflowId,
    new Date(Math.min(...starts) + CLOCK_SKEW_MS),
    new Date(Math.max(...starts) + CLOCK_SKEW_MS)
  );
  const perRun = pending.map((p) => ({
    hash: p.hash,
    candidates: candidatesForRun(all, p.startedAt),
  }));
  const versions = [
    ...new Set(perRun.flatMap((r) => r.candidates.map((c) => c.version))),
  ];
  const pairs =
    versions.length > 0
      ? await hashVersions(workflowId, versions)
      : new Map<number, HashPair>();
  const seen = new Set<string>();
  const entries: VersionEntry[] = [];
  for (const run of perRun) {
    for (const c of run.candidates) {
      const pair = pairs.get(c.version);
      const key = `${run.hash}@${c.version}`;
      if (
        !pair ||
        seen.has(key) ||
        (pair.current !== run.hash && pair.legacy !== run.hash)
      ) {
        continue;
      }
      seen.add(key);
      entries.push({
        hash: run.hash,
        version: c.version,
        createdAt: pair.createdAt,
      });
    }
  }
  return entries;
}

/** Resolve the version each run executed from its executed_workflow_hash, under either hash rule. */
export async function buildRanVersionResolver(
  workflowId: string,
  executions: Run[]
): Promise<(hash: string | null, startedAt: Date | null) => number | null> {
  const ranHashes = [
    ...new Set(executions.map((e) => e.executedWorkflowHash).filter(Boolean)),
  ] as string[];
  const rows =
    ranHashes.length > 0
      ? await db
          .select({
            version: workflowHistory.version,
            contentHash: workflowHistory.contentHash,
            createdAt: workflowHistory.createdAt,
          })
          .from(workflowHistory)
          .where(
            and(
              eq(workflowHistory.workflowId, workflowId),
              inArray(workflowHistory.contentHash, ranHashes)
            )
          )
      : [];
  const stored: VersionEntry[] = rows.map((h) => ({
    hash: h.contentHash,
    version: h.version,
    createdAt: h.createdAt,
  }));
  const matched = new Set(stored.map((h) => h.hash));
  const unmatched = new Set(ranHashes.filter((h) => !matched.has(h)));
  const historyRows: VersionEntry[] =
    unmatched.size > 0
      ? [
          ...stored,
          ...(await entriesFromSnapshots(workflowId, executions, unmatched)),
        ]
      : stored;
  // A revert can give two versions one hash; take the newest created at or before the run started.
  return (hash: string | null, startedAt: Date | null): number | null => {
    if (!hash) {
      return null;
    }
    const candidates = historyRows.filter((h) => h.hash === hash);
    if (candidates.length <= 1) {
      return candidates[0]?.version ?? null;
    }
    const at = startedAt ?? new Date(0);
    const eligible = candidates.filter((c) => c.createdAt <= at);
    const pool = eligible.length > 0 ? eligible : candidates;
    return pool.reduce((best, c) => (c.version > best.version ? c : best))
      .version;
  };
}
