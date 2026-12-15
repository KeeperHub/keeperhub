/**
 * Block Dispatcher
 *
 * Monitors blockchain blocks via WebSocket and enqueues block-triggered
 * workflows to SQS. Runs as a standalone long-lived process.
 *
 * Usage:
 *   pnpm block-dispatcher
 *
 * Environment variables:
 *   KEEPERHUB_API_URL      - KeeperHub API URL (default: http://localhost:3000)
 *   INTERNAL_SERVICE_HMAC_SECRET - HMAC signing secret for internal service auth
 *   RECONCILE_INTERVAL_MS  - How often to refetch workflows (default: 30000)
 *   SQS_QUEUE_URL          - SQS queue URL
 *   AWS_REGION             - AWS region
 *   AWS_ENDPOINT_URL       - LocalStack endpoint (local dev only)
 *   HEALTH_PORT            - Health check server port (default: 3050)
 */

// Normalize all console.* output in this process to canonical JSON. Must be
// the first import so the patch installs before any module logs.
import "../log-facade.js";
import { runChainDispatcher } from "../lib/run-chain-dispatcher.js";
import { metrics, registry } from "./metrics.js";
import { BlockMonitorService } from "./monitor-service.js";

runChainDispatcher({
  logTag: "BlockDispatcher",
  serviceName: "block-dispatcher",
  defaultLeaseName: "block-dispatcher-leader",
  service: new BlockMonitorService(),
  metrics,
  registry,
});
