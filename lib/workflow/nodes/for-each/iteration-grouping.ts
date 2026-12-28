/**
 * Pure helper functions for grouping For Each execution logs by iteration.
 *
 * Shared by:
 *   - components/workflow/workflow-runs.tsx (UI rendering)
 *   - tests/unit/iteration-grouping.test.ts
 *
 * Uses a generic constraint so callers pass their own log type (e.g., the
 * upstream ExecutionLog) without this module redefining it.
 */

import { isTruncatedOutput } from "@/lib/workflow/output-limits";

/** Discriminant value for For Each group entries in grouped log output. */
export const FOR_EACH_GROUP_TYPE = "for-each-group" as const;

/** Minimal fields the grouping functions require from a log entry. */
export type IterationLogFields = {
  nodeId: string;
  nodeType: string;
  startedAt: Date;
  iterationIndex: number | null;
  forEachNodeId: string | null;
};

type TimedLogFields = IterationLogFields & {
  completedAt: Date | string | null;
};

export type IterationGroup<T extends IterationLogFields> = {
  iterationIndex: number;
  logs: T[];
};

export type GroupedLogEntry<T extends IterationLogFields> =
  | { type: "standalone"; log: T }
  | {
      type: typeof FOR_EACH_GROUP_TYPE;
      forEachLog: T;
      iterations: IterationGroup<T>[];
      collectLog: T | null;
    };

/** Pre-built lookup maps for child and collect logs, keyed by forEachNodeId. */
export type ChildLogsLookup<T extends IterationLogFields> = {
  childLogs: Map<string, T[]>;
  collectLogs: Map<string, T[]>;
  /** For Each nodeId -> sorted invocation logs (multiple when nested). */
  invocations: Map<string, T[]>;
  /** For Each log -> when the same node starts again; not set for its last one. */
  nextStarts: Map<T, number>;
};

const startOf = (log: IterationLogFields): number =>
  new Date(log.startedAt).getTime();

const sortByStartedAt = <T extends IterationLogFields>(a: T, b: T): number =>
  startOf(a) - startOf(b);

/** The first index of logs sorted by start that starts at `time` or later. */
function indexFrom(logs: IterationLogFields[], time: number): number {
  let low = 0;
  let high = logs.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (startOf(logs[middle]) < time) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/**
 * Build lookup maps from a flat log array. Call once on the full log set
 * and pass the result to recursive `groupLogsByIteration` calls so nested
 * For Each nodes can find their children.
 */
export function buildChildLogsLookup<T extends IterationLogFields>(
  logs: T[]
): ChildLogsLookup<T> {
  const childLogs = new Map<string, T[]>();
  const collectLogs = new Map<string, T[]>();
  const invocations = new Map<string, T[]>();

  for (const log of logs) {
    if (log.forEachNodeId !== null && log.iterationIndex !== null) {
      const existing = childLogs.get(log.forEachNodeId) ?? [];
      existing.push(log);
      childLogs.set(log.forEachNodeId, existing);
    } else if (
      log.forEachNodeId !== null &&
      log.iterationIndex === null &&
      log.nodeType === "Collect"
    ) {
      const existing = collectLogs.get(log.forEachNodeId) ?? [];
      existing.push(log);
      collectLogs.set(log.forEachNodeId, existing);
    }

    if (log.nodeType === "For Each") {
      const existing = invocations.get(log.nodeId) ?? [];
      existing.push(log);
      invocations.set(log.nodeId, existing);
    }
  }

  // Sorted by startedAt, so that a loop's time window is found without a scan.
  const nextStarts = new Map<T, number>();
  for (const arr of invocations.values()) {
    arr.sort(sortByStartedAt);
    for (let i = 1; i < arr.length; i++) {
      nextStarts.set(arr[i - 1], startOf(arr[i]));
    }
  }
  for (const arr of [...collectLogs.values(), ...childLogs.values()]) {
    arr.sort(sortByStartedAt);
  }

  return { childLogs, collectLogs, invocations, nextStarts };
}

/**
 * Group child logs by iteration index and sort them chronologically.
 */
export function buildIterationGroups<T extends IterationLogFields>(
  childLogs: T[]
): IterationGroup<T>[] {
  const iterationMap = new Map<number, T[]>();
  for (const child of childLogs) {
    const idx = child.iterationIndex ?? 0;
    const existing = iterationMap.get(idx) ?? [];
    existing.push(child);
    iterationMap.set(idx, existing);
  }

  return Array.from(iterationMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([index, iterLogs]) => ({
      iterationIndex: index,
      logs: iterLogs.sort(
        (a, b) =>
          new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()
      ),
    }));
}

/**
 * Transform a flat log array into grouped entries where For Each body
 * node logs are nested under their parent For Each node by iteration.
 *
 * Pass a pre-built `lookup` (from `buildChildLogsLookup`) when calling
 * recursively on iteration sub-arrays so nested For Each nodes can find
 * their children in the full log set.
 */
export function groupLogsByIteration<T extends IterationLogFields>(
  logs: T[],
  lookup?: ChildLogsLookup<T>
): GroupedLogEntry<T>[] {
  const {
    childLogs: forEachChildLogs,
    collectLogs: forEachCollectLogs,
    invocations: forEachInvocations,
    nextStarts,
  } = lookup ?? buildChildLogsLookup(logs);

  // Track which node IDs are present in the current logs array so we only
  // skip body logs whose parent For Each is in this array.  In recursive
  // calls (iterating over an outer iteration's sub-logs), the parent For
  // Each is NOT in the array, so nested For Each nodes won't be skipped.
  const nodeIdsInLogs = new Set<string>();
  for (const log of logs) {
    nodeIdsInLogs.add(log.nodeId);
  }

  const result: GroupedLogEntry<T>[] = [];

  for (const log of logs) {
    // Skip iteration body logs whose parent For Each is in this logs array
    if (
      log.forEachNodeId !== null &&
      log.iterationIndex !== null &&
      nodeIdsInLogs.has(log.forEachNodeId)
    ) {
      continue;
    }

    // Skip Collect logs linked to a For Each -- they'll be attached to their group
    if (
      log.nodeType === "Collect" &&
      log.forEachNodeId !== null &&
      log.iterationIndex === null &&
      forEachCollectLogs.has(log.forEachNodeId)
    ) {
      continue;
    }

    // For Each parent with child logs: build iteration groups
    if (log.nodeType === "For Each" && forEachChildLogs.has(log.nodeId)) {
      const allChildren = forEachChildLogs.get(log.nodeId) ?? [];
      const invocs = forEachInvocations.get(log.nodeId) ?? [];
      const allCollects = forEachCollectLogs.get(log.nodeId) ?? [];

      let children: T[];
      let collectLog: T | null;

      if (invocs.length > 1) {
        // Multi-invocation (nested For Each): filter by time window
        const thisStart = startOf(log);
        const nextStart = nextStarts.get(log) ?? Number.POSITIVE_INFINITY;
        children = allChildren.slice(
          indexFrom(allChildren, thisStart),
          indexFrom(allChildren, nextStart)
        );
        const collect = allCollects[indexFrom(allCollects, thisStart)];
        collectLog = collect && startOf(collect) < nextStart ? collect : null;
      } else {
        children = allChildren;
        collectLog = allCollects[0] ?? null;
      }

      const iterations = buildIterationGroups(children);
      result.push({
        type: FOR_EACH_GROUP_TYPE,
        forEachLog: log,
        iterations,
        collectLog,
      });
    } else {
      result.push({ type: "standalone", log });
    }
  }

  return result;
}

/** Whether more than one iteration has a loop inside. */
function hasSeveralInnerLoops<T extends IterationLogFields>(
  iterations: IterationGroup<T>[]
): boolean {
  const withLoopInside = iterations.filter(({ logs }) =>
    logs.some((log) => log.nodeType === "For Each")
  );
  return withLoopInside.length > 1;
}

/**
 * Whether a loop's iterations can have run at the same time. A For Each step's
 * input is its settings; one too large to be sent says nothing.
 */
export function canRunAtOnce(forEachInput: unknown): boolean {
  const { concurrency, concurrencyLimit } = (forEachInput ?? {}) as {
    concurrency?: unknown;
    concurrencyLimit?: unknown;
  };
  return (
    concurrency === "parallel" ||
    (concurrency === "custom" && Number(concurrencyLimit) > 1) ||
    isTruncatedOutput(forEachInput)
  );
}

/**
 * Whether steps of the loops inside can be under the wrong iteration. They are
 * placed by start time alone, which fails when iterations ran at the same time.
 */
export function hasMixedInnerSteps<T extends IterationLogFields>(
  mayOverlap: boolean,
  iterations: IterationGroup<T>[]
): boolean {
  return mayOverlap && hasSeveralInnerLoops(iterations);
}

/** Whether one of these steps failed, or one in the loops inside them. */
export function hasFailedStep<
  T extends IterationLogFields & { status: string },
>(logs: T[], lookup: ChildLogsLookup<T>): boolean {
  const isFailed = (log: T | null): boolean => log?.status === "error";
  return groupLogsByIteration(logs, lookup).some((entry) =>
    entry.type === FOR_EACH_GROUP_TYPE
      ? isFailed(entry.forEachLog) ||
        isFailed(entry.collectLog) ||
        entry.iterations.some((inner) => hasFailedStep(inner.logs, lookup))
      : isFailed(entry.log)
  );
}

/**
 * How long a loop or one of its iterations took: from its first step's start
 * to its last step's end, so steps that ran at the same time count once. A
 * step without an end is left out; null when none has ended.
 */
export function iterationsLengthMs<T extends TimedLogFields>(
  iterations: IterationGroup<T>[],
  lookup: ChildLogsLookup<T>
): number | null {
  const span = {
    start: Number.POSITIVE_INFINITY,
    end: Number.NEGATIVE_INFINITY,
  };
  for (const { logs } of iterations) {
    stretch(span, logs, lookup);
  }
  return span.end >= span.start ? span.end - span.start : null;
}

/** Widens `span` to hold these steps and those of the loops inside. */
function stretch<T extends TimedLogFields>(
  span: { start: number; end: number },
  logs: T[],
  lookup: ChildLogsLookup<T>
): void {
  for (const entry of groupLogsByIteration(logs, lookup)) {
    const isLoop = entry.type === FOR_EACH_GROUP_TYPE;
    const own = isLoop ? [entry.forEachLog, entry.collectLog] : [entry.log];
    for (const log of own) {
      if (log) {
        span.start = Math.min(span.start, startOf(log));
      }
      if (log?.completedAt) {
        span.end = Math.max(span.end, new Date(log.completedAt).getTime());
      }
    }
    for (const inner of isLoop ? entry.iterations : []) {
      stretch(span, inner.logs, lookup);
    }
  }
}
