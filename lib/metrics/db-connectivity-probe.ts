/**
 * Database Connectivity Probe
 *
 * Every DB_PROBE_INTERVAL_MS (default 60s) each app pod runs `select 1` through
 * its own pool (`pool`) and on a fresh connection (`direct`), each attempt
 * bounded by DB_PROBE_TIMEOUT_MS and retried DB_PROBE_ATTEMPTS times. Pool down
 * with direct up is this pod's pool; both down is the network or the database.
 *
 * Started lazily on the first /api/metrics/api scrape, like the RPC probe.
 */

import "server-only";

import postgres from "postgres";
import { queryClient } from "@/lib/db";
import { getDatabaseUrl } from "@/lib/db/connection-utils";
import { ErrorCategory, logInfo, logSystemError } from "@/lib/logging";
import { withTimeout } from "@/lib/utils/with-timeout";
import { dbProbeMetrics } from "./collectors/prometheus";

export type DbProbePath = "pool" | "direct";

export type DbProbeFailureReason =
  | "timeout"
  | "connect"
  | "too_many_connections"
  | "error";

const PROBE_PATHS: readonly DbProbePath[] = ["pool", "direct"];

const RETRY_DELAY_MS = 500;

// Shown in pg_stat_activity, so the probe's own connection is easy to tell apart.
const PROBE_APPLICATION_NAME = "keeperhub-db-probe";

const CONNECT_ERROR_CODES = new Set([
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

// 53300 too_many_connections, 53400 configuration_limit_exceeded.
const TOO_MANY_CONNECTIONS_CODES = new Set(["53300", "53400"]);

// 57014 query_canceled: the server-side statement_timeout fired.
const STATEMENT_TIMEOUT_CODE = "57014";

function positiveIntFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function probeIntervalMs(): number {
  return positiveIntFromEnv("DB_PROBE_INTERVAL_MS", 60_000);
}

export function probeTimeoutMs(): number {
  return positiveIntFromEnv("DB_PROBE_TIMEOUT_MS", 3000);
}

export function probeAttempts(): number {
  return positiveIntFromEnv("DB_PROBE_ATTEMPTS", 3);
}

function timeoutMessage(timeoutMs: number): string {
  return `Timeout after ${timeoutMs}ms`;
}

export function classifyDbProbeError(
  error: unknown,
  timeoutMs: number
): DbProbeFailureReason {
  if (!(error instanceof Error)) {
    return "error";
  }
  if (error.message === timeoutMessage(timeoutMs)) {
    return "timeout";
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") {
    return "error";
  }
  if (code === STATEMENT_TIMEOUT_CODE) {
    return "timeout";
  }
  if (TOO_MANY_CONNECTIONS_CODES.has(code)) {
    return "too_many_connections";
  }
  if (CONNECT_ERROR_CODES.has(code)) {
    return "connect";
  }
  return "error";
}

async function probePool(timeoutMs: number): Promise<void> {
  const query = queryClient`select 1`;
  try {
    await withTimeout(query, timeoutMs);
  } catch (error) {
    // A query still waiting for a pooled connection is dropped from the queue.
    query.cancel();
    throw error;
  }
}

async function probeDirect(timeoutMs: number): Promise<void> {
  const client = postgres(getDatabaseUrl(), {
    max: 1,
    connect_timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
    onnotice: () => undefined,
    connection: {
      application_name: PROBE_APPLICATION_NAME,
      statement_timeout: timeoutMs,
    },
  });
  try {
    await withTimeout(client`select 1`, timeoutMs);
  } finally {
    await client.end({ timeout: 0 }).catch(() => undefined);
  }
}

const PROBES: Record<DbProbePath, (timeoutMs: number) => Promise<void>> = {
  pool: probePool,
  direct: probeDirect,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Hot-reload safe: keep the timer and state on globalThis.
const globalForDbProbe = globalThis as unknown as {
  dbProbeTimer: ReturnType<typeof setInterval> | undefined;
  dbProbeRunning: boolean | undefined;
  dbProbeDown: Partial<Record<DbProbePath, boolean>> | undefined;
};

function downState(): Partial<Record<DbProbePath, boolean>> {
  globalForDbProbe.dbProbeDown ??= {};
  return globalForDbProbe.dbProbeDown;
}

/**
 * Probe one path, retrying until an attempt succeeds or attempts run out.
 * Returns whether the path is up.
 */
export async function probePath(path: DbProbePath): Promise<boolean> {
  const timeoutMs = probeTimeoutMs();
  const attempts = probeAttempts();
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const start = performance.now();
    try {
      await PROBES[path](timeoutMs);
      dbProbeMetrics.latency.observe({ path }, performance.now() - start);
      dbProbeMetrics.up.set({ path }, 1);
      dbProbeMetrics.lastSuccess.set({ path }, Date.now() / 1000);
      if (downState()[path]) {
        downState()[path] = false;
        logInfo("[DB Probe] Database reachable again", {
          path,
          attempt: String(attempt),
        });
      }
      return true;
    } catch (error) {
      lastError = error;
      dbProbeMetrics.latency.observe({ path }, performance.now() - start);
      dbProbeMetrics.failures.inc({
        path,
        reason: classifyDbProbeError(error, timeoutMs),
      });
      if (attempt < attempts) {
        await sleep(RETRY_DELAY_MS);
      }
    }
  }

  dbProbeMetrics.up.set({ path }, 0);
  if (!downState()[path]) {
    downState()[path] = true;
    logSystemError(
      ErrorCategory.DATABASE,
      "[DB Probe] Database unreachable",
      lastError,
      {
        path,
        attempts: String(attempts),
        reason: classifyDbProbeError(lastError, timeoutMs),
      }
    );
  }
  return false;
}

/** Run both paths once. Skips if the previous run has not finished. */
export async function runDbProbe(): Promise<void> {
  if (globalForDbProbe.dbProbeRunning) {
    return;
  }
  globalForDbProbe.dbProbeRunning = true;
  try {
    await Promise.allSettled(PROBE_PATHS.map((path) => probePath(path)));
  } finally {
    globalForDbProbe.dbProbeRunning = false;
  }
}

/** Start the probe. Idempotent; the timer never keeps the process alive. */
export function startDbConnectivityProbe(): void {
  if (globalForDbProbe.dbProbeTimer !== undefined) {
    return;
  }
  runDbProbe().catch(() => undefined);
  globalForDbProbe.dbProbeTimer = setInterval(() => {
    runDbProbe().catch(() => undefined);
  }, probeIntervalMs());
  globalForDbProbe.dbProbeTimer.unref();
}

export function stopDbConnectivityProbe(): void {
  if (globalForDbProbe.dbProbeTimer !== undefined) {
    clearInterval(globalForDbProbe.dbProbeTimer);
    globalForDbProbe.dbProbeTimer = undefined;
  }
}
