/**
 * Schedule Dispatcher Script
 *
 * Runs continuously and evaluates workflow schedules on aligned minute
 * boundaries. Dispatches matching cron expressions to SQS for execution.
 *
 * Usage:
 *   pnpm dispatcher
 *
 * Environment variables:
 *   KEEPERHUB_API_URL - KeeperHub API URL (default: http://localhost:3000)
 *   INTERNAL_SERVICE_HMAC_SECRET - HMAC signing secret for internal service auth
 *   AWS_ENDPOINT_URL  - LocalStack endpoint (default: http://localhost:4566)
 *   SQS_QUEUE_URL     - SQS queue URL (default: LocalStack queue)
 *   HEALTH_PORT       - Health check server port (default: 3060)
 *   TICK_OFFSET_MS    - Milliseconds past the minute boundary to fire
 *                       (default: 2000). Cron occurrences land at :00;
 *                       firing at :02 guarantees they are always in the past
 *                       and still well within the 5-second SLA.
 */

// Normalize all console.* output in this process to canonical JSON. Must be
// the first import so the patch installs before any module logs.
import "../log-facade.js";
import express from "express";
import { KEEPERHUB_URL, SQS_QUEUE_URL } from "../lib/config.js";
import {
  type LeaderElectionHandle,
  runWithLeaderElection,
} from "../lib/leader-election.js";
import { registry } from "./metrics.js";
import { ScheduleTicker, TICK_OFFSET_MS } from "./ticker.js";

// Log and swallow detached promise rejections so transient failures do not
// crash the dispatcher (Node v15+ exits on unhandled rejection by default).
process.on("unhandledRejection", (reason: unknown) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? reason.stack : "";
  console.error(`[Dispatcher] Unhandled rejection: ${message}`, stack);
});

// Uncaught sync exceptions indicate corrupted state; log and exit so the
// orchestrator restarts us cleanly rather than continuing in an unknown state.
process.on("uncaughtException", (error: Error) => {
  console.error(
    `[Dispatcher] Uncaught exception: ${error.message}`,
    error.stack ?? "",
  );
  process.exit(1);
});

async function main(): Promise<void> {
  if (!process.env.INTERNAL_SERVICE_HMAC_SECRET) {
    throw new Error("INTERNAL_SERVICE_HMAC_SECRET is required");
  }
  console.log("[Dispatcher] Starting schedule dispatcher...");
  console.log(`[Dispatcher] KeeperHub URL: ${KEEPERHUB_URL}`);
  console.log(`[Dispatcher] SQS Queue URL: ${SQS_QUEUE_URL}`);
  console.log(
    `[Dispatcher] Tick offset: ${TICK_OFFSET_MS}ms past minute boundary`,
  );

  // Gate dispatching on leadership: with 2 replicas only the elected leader may
  // dispatch, otherwise every schedule fires once per replica. `leading` lets
  // the ticker double-check leadership before a queued tick actually dispatches.
  let leading = false;
  const ticker = new ScheduleTicker(() => leading);

  const election: LeaderElectionHandle = runWithLeaderElection({
    leaseName: process.env.LEASE_NAME ?? "schedule-dispatcher-leader",
    onStartedLeading: ({ annotations }) => {
      leading = true;
      ticker.start(annotations);
    },
    onStoppedLeading: () => {
      leading = false;
      ticker.stop();
    },
    // The end of the last finished window rides the Lease renew so the next
    // leader resumes there.
    getAnnotations: () => ticker.progressAnnotations(),
  });

  const healthApp = express();
  const HEALTH_PORT = process.env.HEALTH_PORT || 3060;

  healthApp.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "schedule-dispatcher",
      leader: election.isLeader(),
      timestamp: new Date().toISOString(),
    });
  });

  healthApp.get("/metrics", async (_req, res) => {
    try {
      res.set("Content-Type", registry.contentType);
      res.end(await registry.metrics());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).send(`Error collecting metrics: ${message}`);
    }
  });

  const healthServer = healthApp.listen(HEALTH_PORT, () => {
    console.log(
      `[Dispatcher] Health/metrics server listening on port ${HEALTH_PORT}`,
    );
  });

  let shuttingDown = false;
  const shutdownHandler = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log("\n[Dispatcher] Shutting down...");
    ticker.stop();
    // Release the lease so a standby takes over promptly, then close.
    void election
      .stop()
      .catch(() => {
        // best-effort; the lease expires on its own if release fails
      })
      .finally(() => {
        healthServer.close(() => {
          console.log("[Dispatcher] Health server closed");
          process.exit(0);
        });
      });
  };

  process.on("SIGINT", shutdownHandler);
  process.on("SIGTERM", shutdownHandler);
  process.on("SIGHUP", shutdownHandler);
  process.on("SIGUSR1", () => {
    console.warn(
      "[Security] SIGUSR1 received; inspector activation suppressed",
    );
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[Dispatcher] Fatal startup error: ${message}`);
  process.exit(1);
});
