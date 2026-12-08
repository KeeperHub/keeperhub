import { ChainLoopService } from "../lib/chain-loop-service.js";
import type { BlockWorkflow } from "../lib/types.js";
import { fetchBlockWorkflows } from "./api-client.js";
import { ChainMonitor } from "./chain-monitor.js";
import { metrics } from "./metrics.js";

/** One ChainMonitor per chain that has active Block trigger workflows. */
export class BlockMonitorService extends ChainLoopService<BlockWorkflow> {
  constructor() {
    super({
      logTag: "BlockMonitorService",
      metrics,
      fetchWorkflows: fetchBlockWorkflows,
      createMonitor: (config) => new ChainMonitor(config),
    });
  }
}
