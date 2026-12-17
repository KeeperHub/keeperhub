/**
 * Shared metric shipping contract between workflow-runner (producer) and
 * executor (aggregator).
 *
 * Ephemeral workflow-runner pods collect counter deltas from their in-process
 * Prometheus registry and POST them to the long-lived executor, which merges
 * them into its own registry. Prometheus then scrapes the executor.
 *
 * Only counters are shipped. Gauges carry state (not accumulations) and
 * histograms cannot be merged without losing bucket fidelity. RPC latency
 * histograms from Job pods are intentionally dropped; executor-native
 * workflows still record them directly. The executor broadcast counter is
 * included: it is bumped by the pod that performed the broadcast and merged
 * additively on the executor side, giving the #2289 broadcast stage a
 * fleet-visible total even where the per-run timestamp is not shipped.
 */

import type { Counter } from "prom-client";

import { isTriggerType } from "../../lib/metrics/types";
import type { DispatchTarget } from "../types";

export type MetricDelta = {
  name: string;
  labels: Record<string, string>;
  value: number;
};

/**
 * A single latency observation from a runner pod: a duration between two
 * recorded stages of one execution, labeled per-run. The executor maps the
 * correlation id back to its ExecutionLatency timeline (rebuilding the
 * observed timestamp for legacy/absent messages) and records the sample into
 * the central histograms the pod cannot reach. Histograms cannot be merged
 * across pods without losing bucket fidelity - point observations can.
 */
export type LatencyObservation = {
  correlationId: string;
  executionId: string;
  workflowId: string;
  triggerType: string;
  dispatchTarget: string;
  /** Stage interval the observation covers: observed->broadcast or received->completed. */
  stage: "observed-broadcast" | "received-completed";
  durationMs: number;
};

export type IngestPayload = {
  deltas: MetricDelta[];
  /** Optional: per-run latency observations from the pod (issue #2289). */
  observations?: LatencyObservation[];
};

async function loadShippableCounters(): Promise<
  Record<string, Counter<string>>
> {
  const {
    rpcMetrics,
    workflowCounterMetrics,
    executorBroadcastsTotal,
    executorBroadcastWriteFailuresTotal,
    bundleSendsTotal,
    bundleBuilderAnswersTotal,
    bundlePaidRevertsTotal,
    bundleSearcherKeyProblemsTotal,
  } = await import("../../lib/metrics/collectors/prometheus");
  return {
    keeperhub_executor_broadcasts_total: executorBroadcastsTotal,
    keeperhub_executor_broadcast_write_failures_total:
      executorBroadcastWriteFailuresTotal,
    keeperhub_rpc_primary_attempts_total: rpcMetrics.primaryAttempts,
    keeperhub_rpc_primary_failures_total: rpcMetrics.primaryFailures,
    keeperhub_rpc_fallback_attempts_total: rpcMetrics.fallbackAttempts,
    keeperhub_rpc_fallback_failures_total: rpcMetrics.fallbackFailures,
    keeperhub_rpc_failover_events_total: rpcMetrics.failoverEvents,
    keeperhub_rpc_recovery_events_total: rpcMetrics.recoveryEvents,
    keeperhub_rpc_both_failed_total: rpcMetrics.bothFailedEvents,
    keeperhub_rpc_errors_by_type_total: rpcMetrics.errorsByType,
    keeperhub_workflow_execution_errors_created_total:
      workflowCounterMetrics.executionErrorsCreated,
    keeperhub_workflow_executions_finished_total:
      workflowCounterMetrics.executionsFinished,
    keeperhub_bundle_sends_total: bundleSendsTotal,
    keeperhub_bundle_builder_answers_total: bundleBuilderAnswersTotal,
    keeperhub_bundle_paid_reverts_total: bundlePaidRevertsTotal,
    keeperhub_bundle_searcher_key_problems_total:
      bundleSearcherKeyProblemsTotal,
  };
}

export const SHIPPABLE_COUNTER_NAMES = [
  "keeperhub_executor_broadcasts_total",
  "keeperhub_executor_broadcast_write_failures_total",
  "keeperhub_rpc_primary_attempts_total",
  "keeperhub_rpc_primary_failures_total",
  "keeperhub_rpc_fallback_attempts_total",
  "keeperhub_rpc_fallback_failures_total",
  "keeperhub_rpc_failover_events_total",
  "keeperhub_rpc_recovery_events_total",
  "keeperhub_rpc_both_failed_total",
  "keeperhub_rpc_errors_by_type_total",
  "keeperhub_workflow_execution_errors_created_total",
  "keeperhub_workflow_executions_finished_total",
  "keeperhub_bundle_sends_total",
  "keeperhub_bundle_builder_answers_total",
  "keeperhub_bundle_paid_reverts_total",
  "keeperhub_bundle_searcher_key_problems_total",
] as const;

export async function collectCounterDeltas(): Promise<MetricDelta[]> {
  const counters = await loadShippableCounters();
  const deltas: MetricDelta[] = [];

  for (const name of SHIPPABLE_COUNTER_NAMES) {
    const counter = counters[name];
    if (!counter) {
      continue;
    }
    const data = await counter.get();
    for (const entry of data.values) {
      if (entry.value > 0) {
        deltas.push({
          name,
          labels: normalizeLabels(entry.labels),
          value: entry.value,
        });
      }
    }
  }

  return deltas;
}

/**
 * Applier for pod latency observations, injected by index.ts to avoid a
 * dependency cycle (the collector needs the registry; the runner bundle must
 * not import it).
 */
export type LatencyObservationApplier = (
  observations: readonly LatencyObservation[]
) => { applied: number; skipped: number };

let applyLatencyObservationsImpl: LatencyObservationApplier | undefined;

/** Register the executor-side applier. No-op when called twice. */
export function setLatencyObservationApplier(
  impl: LatencyObservationApplier
): void {
  applyLatencyObservationsImpl = impl;
}

/**
 * Fold pod observations into the executor's latency timelines and central
 * histograms. Runs on every ingest that carries observations. When no
 * applier is registered (runner bundle, tests without one) observations are
 * still validated by isIngestPayload but simply skipped.
 */
export function applyLatencyObservations(
  observations: readonly LatencyObservation[]
): { applied: number; skipped: number } {
  if (!applyLatencyObservationsImpl) {
    return { applied: 0, skipped: observations.length };
  }
  return applyLatencyObservationsImpl(observations);
}

export async function applyCounterDeltas(
  deltas: readonly MetricDelta[]
): Promise<{ applied: number; skipped: number }> {
  const counters = await loadShippableCounters();
  let applied = 0;
  let skipped = 0;

  for (const delta of deltas) {
    const counter = counters[delta.name];
    const valid = counter && Number.isFinite(delta.value) && delta.value > 0;
    if (!valid) {
      skipped++;
      continue;
    }
    counter.inc(delta.labels, delta.value);
    applied++;
  }

  return { applied, skipped };
}

function normalizeLabels(
  labels: Partial<Record<string, string | number>> | undefined
): Record<string, string> {
  if (!labels) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    if (value !== undefined) {
      out[key] = String(value);
    }
  }
  return out;
}

export function isMetricDelta(value: unknown): value is MetricDelta {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const {
    name,
    labels,
    value: v,
  } = value as {
    name?: unknown;
    labels?: unknown;
    value?: unknown;
  };
  if (typeof name !== "string" || typeof v !== "number") {
    return false;
  }
  if (typeof labels !== "object" || labels === null) {
    return false;
  }
  for (const labelValue of Object.values(labels as Record<string, unknown>)) {
    if (typeof labelValue !== "string") {
      return false;
    }
  }
  return true;
}

export function isIngestPayload(value: unknown): value is IngestPayload {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { deltas, observations } = value as {
    deltas?: unknown;
    observations?: unknown;
  };
  if (!Array.isArray(deltas)) {
    return false;
  }
  if (!deltas.every(isMetricDelta)) {
    return false;
  }
  if (observations !== undefined) {
    if (!Array.isArray(observations) || !observations.every(isLatencyObservation)) {
      return false;
    }
  }
  return true;
}

/**
 * The closed sets the two latency labels may take.
 *
 * Allowlisted here because this validator is the last thing before a value
 * arrives at a metric label: `observation-applier.ts` writes `triggerType` and
 * `dispatchTarget` straight into `trigger_type` and `dispatch_target`. An
 * unexpected value would not corrupt a number - it would mint a new time series
 * for every distinct string a pod sends, which is the metrics-cost failure
 * #2289 rules out by name.
 *
 * Both sets are taken from their owners rather than restated here, because a
 * copy inside a validator fails in the direction that loses data:
 *
 *  - Trigger types come from `isTriggerType`/`TRIGGER_TYPES` (lib/metrics/types),
 *    which includes `scheduled` - the legacy label kept so historical series stay
 *    valid. A hand-written list that omitted it would not corrupt a metric, it
 *    would silently discard observations the platform still emits.
 *  - Dispatch targets are a total map, `Record<DispatchTarget, true>`, so adding
 *    a target to the union without allowing it here is a compile error. A
 *    `readonly DispatchTarget[]` would compile and then drop that target's samples
 *    at runtime, which is the failure this whole change exists to prevent.
 *
 * `isTriggerType` is imported rather than re-implemented: lib/metrics/types has no
 * imports of its own, and observation-applier already imports LabelKeys from it, so
 * this adds nothing to a pod's load.
 */
const DISPATCH_TARGETS: Record<DispatchTarget, true> = {
  "k8s-job": true,
  "in-process": true,
  api: true,
  "warm-pool": true,
};

function isDispatchTarget(value: string): value is DispatchTarget {
  // hasOwn, not `value in`: the key arrives over the network, so inherited
  // members like `toString` must not read as a valid target.
  return Object.hasOwn(DISPATCH_TARGETS, value);
}

export function isLatencyObservation(value: unknown): value is LatencyObservation {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const o = value as Record<string, unknown>;
  return (
    typeof o.correlationId === "string" &&
    typeof o.executionId === "string" &&
    typeof o.workflowId === "string" &&
    typeof o.triggerType === "string" &&
    isTriggerType(o.triggerType) &&
    typeof o.dispatchTarget === "string" &&
    isDispatchTarget(o.dispatchTarget) &&
    (o.stage === "observed-broadcast" || o.stage === "received-completed") &&
    typeof o.durationMs === "number" &&
    Number.isFinite(o.durationMs) &&
    o.durationMs >= 0
  );
}
