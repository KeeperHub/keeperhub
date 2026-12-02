import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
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

/** The newest versions at the run's start, found through the (workflow_id, version) index. */
async function candidateVersions(
  workflowId: string,
  startedAt: Date
): Promise<number[]> {
  const rows = await db
    .select({ version: workflowHistory.version })
    .from(workflowHistory)
    .where(
      and(
        eq(workflowHistory.workflowId, workflowId),
        lte(
          workflowHistory.createdAt,
          new Date(startedAt.getTime() + CLOCK_SKEW_MS)
        )
      )
    )
    .orderBy(desc(workflowHistory.version))
    .limit(SNAPSHOTS_PER_RUN);
  return rows.map((row) => row.version);
}

async function entriesForRun(
  workflowId: string,
  hash: string,
  startedAt: Date
): Promise<VersionEntry[]> {
  const versions = await candidateVersions(workflowId, startedAt);
  if (versions.length === 0) {
    return [];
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
        inArray(workflowHistory.version, versions)
      )
    );
  return rows
    .filter(
      (row) =>
        hashWorkflowDefinition(row.nodes, row.edges) === hash ||
        legacyHashWorkflowDefinition(row.nodes, row.edges) === hash
    )
    .map((row) => ({ hash, version: row.version, createdAt: row.createdAt }));
}

/** Entries for runs whose hash joined no content_hash, found by rehashing the snapshots around their start. */
async function entriesFromSnapshots(
  workflowId: string,
  runs: Run[],
  unmatched: Set<string>
): Promise<VersionEntry[]> {
  const seen = new Set<string>();
  const lookups: Promise<VersionEntry[]>[] = [];
  for (const run of runs) {
    const hash = run.executedWorkflowHash;
    if (!(hash && run.startedAt && unmatched.has(hash))) {
      continue;
    }
    const key = `${hash}@${run.startedAt.getTime()}`;
    if (!seen.has(key)) {
      seen.add(key);
      lookups.push(entriesForRun(workflowId, hash, run.startedAt));
    }
  }
  return (await Promise.all(lookups)).flat();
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
