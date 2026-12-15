/**
 * Process runner shared by the chain dispatchers (block-dispatcher,
 * tx-dispatcher): crash guards, leader election with the per-chain progress
 * handoff on the Lease, the /health and /metrics server, and shutdown.
 */

import express from "express";
import type { Registry } from "prom-client";
import {
  BLOCK_PROGRESS_ANNOTATION,
  parseBlockProgress,
  serializeBlockProgress,
} from "./block-progress.js";
import type { ChainLoopService } from "./chain-loop-service.js";
import {
  KEEPERHUB_URL,
  RECONCILE_INTERVAL_MS,
  SQS_QUEUE_URL,
} from "./config.js";
import {
  type LeaderElectionHandle,
  runWithLeaderElection,
} from "./leader-election.js";
import type { ChainMetrics } from "./metrics.js";

type ChainDispatcherOptions<W> = {
  // Log prefix tag, e.g. "BlockDispatcher".
  logTag: string;
  // Service name reported by /health, e.g. "block-dispatcher".
  serviceName: string;
  defaultLeaseName: string;
  service: ChainLoopService<W>;
  metrics: ChainMetrics;
  registry: Registry;
};

const RECOVERABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "EPIPE",
  "ENOTFOUND",
]);

function isRecoverableNetworkError(error: Error): boolean {
  const message = error.message ?? "";
  const code = (error as Error & { code?: string }).code ?? "";

  if (RECOVERABLE_NETWORK_CODES.has(code)) {
    return true;
  }

  // ws library emits "Unexpected server response: <status>" on non-101
  // upgrade responses (HTTP 429 rate limits, 5xx, etc.). These should never
  // crash the dispatcher — the offending chain monitor will handle reconnect.
  if (message.includes("Unexpected server response")) {
    return true;
  }

  return false;
}

export function runChainDispatcher<W>(
  options: ChainDispatcherOptions<W>,
): void {
  const { logTag, serviceName, service, metrics, registry } = options;
  const tag = `[${logTag}]`;

  // Ethers v6 WebSocketProvider teardown produces a detached eth_unsubscribe
  // rejection when the socket dies mid-subscription; log and swallow so Node
  // does not exit the process on transient RPC failures.
  process.on("unhandledRejection", (reason: unknown) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    const stack = reason instanceof Error ? reason.stack : "";
    metrics.recordUnhandledRejection();
    console.error(`${tag} Unhandled rejection: ${message}`, stack);
  });

  // Uncaught sync exceptions indicate corrupted state in the general case, BUT
  // transient network/WebSocket errors (e.g. HTTP 429 on a WS upgrade) bubble
  // up here because ethers v6 does not attach an 'error' listener on the
  // underlying ws. Crashing the whole dispatcher on a single chain's rate limit
  // takes down monitoring for every other chain in the pod. Classify and only
  // exit on truly unknown errors.
  process.on("uncaughtException", (error: Error) => {
    if (isRecoverableNetworkError(error)) {
      console.warn(
        `${tag} Recoverable network error (continuing): ${error.message}`,
      );
      return;
    }
    console.error(
      `${tag} Uncaught exception: ${error.message}`,
      error.stack ?? "",
    );
    process.exit(1);
  });

  async function main(): Promise<void> {
    if (!process.env.INTERNAL_SERVICE_HMAC_SECRET) {
      throw new Error("INTERNAL_SERVICE_HMAC_SECRET is required");
    }
    console.log(`${tag} Starting ${serviceName}...`);
    console.log(`${tag} KeeperHub URL: ${KEEPERHUB_URL}`);
    console.log(`${tag} SQS Queue URL: ${SQS_QUEUE_URL}`);
    console.log(`${tag} Reconcile interval: ${RECONCILE_INTERVAL_MS}ms`);

    // Gate chain monitoring on leadership: with 2 replicas only the elected
    // leader opens WebSocket subscriptions and enqueues, otherwise every block
    // triggers once per replica (and doubles upstream RPC/WSS load). On losing
    // leadership the standby tears its monitors down via service.stop().
    // Per-chain progress rides the Lease renew so the next leader resumes there.
    const election: LeaderElectionHandle = runWithLeaderElection({
      leaseName: process.env.LEASE_NAME ?? options.defaultLeaseName,
      onStartedLeading: async ({ annotations }) => {
        console.log(`${tag} Became leader — starting monitors`);
        await service.start(
          parseBlockProgress(annotations[BLOCK_PROGRESS_ANNOTATION]),
        );
      },
      onStoppedLeading: async () => {
        console.log(`${tag} Lost leadership — stopping monitors`);
        await service.stop();
      },
      getAnnotations: () => ({
        [BLOCK_PROGRESS_ANNOTATION]: serializeBlockProgress(
          service.getResumeBlocks(),
        ),
      }),
    });

    // Start health check server
    const healthApp = express();
    const HEALTH_PORT = process.env.HEALTH_PORT || 3050;

    healthApp.get("/health", (_req, res) => {
      const health = service.getHealth();
      const statusCode = health.healthy ? 200 : 503;
      res.status(statusCode).json({
        status: health.status,
        service: serviceName,
        leader: election.isLeader(),
        timestamp: new Date().toISOString(),
        monitors: health.monitors,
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
        `${tag} Health check server listening on port ${HEALTH_PORT}`,
      );
    });

    // Shutdown handler
    let shuttingDown = false;
    const shutdownHandler = async () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      console.log(`\n${tag} Shutting down...`);
      // Release the lease first so a standby can take over promptly, then tear
      // down our own monitors and close.
      await election.stop().catch(() => {
        // best-effort; the lease expires on its own if release fails
      });
      await service.stop();
      healthServer.close(() => {
        console.log(`${tag} Health server closed`);
        process.exit(0);
      });
    };

    process.on("SIGINT", () => shutdownHandler());
    process.on("SIGTERM", () => shutdownHandler());
    process.on("SIGHUP", () => shutdownHandler());
    process.on("SIGUSR1", () => {
      console.warn(
        "[Security] SIGUSR1 received; inspector activation suppressed",
      );
    });
  }

  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${tag} Fatal startup error: ${message}`);
    process.exit(1);
  });
}
