import { Counter } from "prom-client";
import { createChainMetrics } from "../lib/metrics.js";

const PREFIX = "keeperhub_tx_dispatcher";

// The tx dispatcher's process-wide metrics, exposed by index.ts at /metrics.
export const { registry, metrics } = createChainMetrics({
  prefix: PREFIX,
  workflowKind: "Function Call trigger",
});

const callsMatchedTotal = new Counter({
  name: `${PREFIX}_calls_matched_total`,
  help: "Transactions that matched a Function Call workflow (contract, function and argument filters), per chain, counted once per workflow and transaction.",
  labelNames: ["chain"] as const,
  registers: [registry],
});

const fetchErrorsTotal = new Counter({
  name: `${PREFIX}_fetch_errors_total`,
  help: "Node requests that failed after their retry, per chain and method (eth_getBlockByHash, eth_getTransactionReceipt). The block is held and retried; sustained growth ends in blocks_skipped_total.",
  labelNames: ["chain", "method"] as const,
  registers: [registry],
});

export const txMetrics = {
  recordCallsMatched(chain: string, count: number): void {
    callsMatchedTotal.inc({ chain }, count);
  },
  recordFetchError(chain: string, method: string): void {
    fetchErrorsTotal.inc({ chain, method });
  },
};
