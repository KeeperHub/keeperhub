import { normalizeRunsResponse, type WireRunsResponse } from "./runs-response";
import type {
  AnalyticsSummary,
  RpcUsageResponse,
  RunFacets,
  RunsResponse,
  TimeSeriesResponse,
} from "./types";

// Each returns null for a body the page cannot show, so it counts as failed.

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function readSummary(body: unknown): AnalyticsSummary | null {
  return isObject(body) &&
    typeof body.totalRuns === "number" &&
    typeof body.totalGasWei === "string" &&
    typeof body.successRate === "number" &&
    (body.avgDurationMs === null || typeof body.avgDurationMs === "number")
    ? (body as AnalyticsSummary)
    : null;
}

export function readTimeSeries(body: unknown): TimeSeriesResponse | null {
  return isObject(body) && Array.isArray(body.buckets)
    ? (body as TimeSeriesResponse)
    : null;
}

export function readRpcUsage(body: unknown): RpcUsageResponse | null {
  return isObject(body) &&
    isObject(body.summary) &&
    Array.isArray(body.buckets) &&
    Array.isArray(body.ownRpcOnlyChains)
    ? (body as RpcUsageResponse)
    : null;
}

/** @param shownTotal the total to keep when the request asked for none */
export function readRuns(
  body: unknown,
  shownTotal?: number
): RunsResponse | null {
  return isObject(body) && Array.isArray(body.runs)
    ? normalizeRunsResponse(body as WireRunsResponse, shownTotal)
    : null;
}

export function readFacets(body: unknown): RunFacets | null {
  return isObject(body) && isObject(body.statusCounts)
    ? (body as RunFacets)
    : null;
}
