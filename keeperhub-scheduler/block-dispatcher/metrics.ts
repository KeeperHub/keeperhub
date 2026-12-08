import { createChainMetrics } from "../lib/metrics.js";

// The block dispatcher's process-wide metrics, exposed by index.ts at /metrics.
export const { registry, metrics } = createChainMetrics({
  prefix: "keeperhub_block_dispatcher",
  workflowKind: "block-trigger",
});
