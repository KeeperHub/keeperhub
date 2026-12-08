/**
 * Tx Dispatcher
 *
 * Reads every block, with its transactions, of each chain that has a Function
 * Call trigger workflow, and enqueues a run for each transaction that calls a
 * watched contract function. Runs as a standalone long-lived process.
 *
 * Usage:
 *   pnpm tx-dispatcher
 *
 * Environment variables:
 *   KEEPERHUB_API_URL      - KeeperHub API URL (default: http://localhost:3000)
 *   INTERNAL_SERVICE_HMAC_SECRET - HMAC signing secret for internal service auth
 *   RECONCILE_INTERVAL_MS  - How often to refetch workflows (default: 30000)
 *   CHAIN_IDS              - Comma-separated chain ids to watch (default: all)
 *   MAX_BACKFILL_SECONDS   - Block time a gap is backfilled over (default: 600)
 *   SQS_QUEUE_URL          - SQS queue URL
 *   AWS_REGION             - AWS region
 *   AWS_ENDPOINT_URL       - LocalStack endpoint (local dev only)
 *   HEALTH_PORT            - Health check server port (default: 3050)
 */

// Normalize all console.* output in this process to canonical JSON. Must be
// the first import so the patch installs before any module logs.
import "../log-facade.js";
import { ChainLoopService } from "../lib/chain-loop-service.js";
import { runChainDispatcher } from "../lib/run-chain-dispatcher.js";
import type { CallWorkflow } from "../lib/types.js";
import { fetchCallWorkflows } from "./api-client.js";
import { metrics, registry } from "./metrics.js";
import { TxMonitor } from "./tx-monitor.js";

runChainDispatcher({
  logTag: "TxDispatcher",
  serviceName: "tx-dispatcher",
  defaultLeaseName: "tx-dispatcher-leader",
  service: new ChainLoopService<CallWorkflow>({
    logTag: "TxMonitorService",
    metrics,
    fetchWorkflows: fetchCallWorkflows,
    createMonitor: (config) => new TxMonitor(config),
  }),
  metrics,
  registry,
});
