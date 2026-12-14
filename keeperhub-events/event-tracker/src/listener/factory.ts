import { SQS_QUEUE_URL } from "../../lib/config/environment";
import { sqs } from "../../lib/sqs-client";
import { logger } from "../../lib/utils/logger";
import { FallbackParkedLogStore } from "../chains/confirmation-gate";
import { createRedisParkedLogStore } from "../chains/confirmation-store-redis";
import { chainProviderManager } from "../chains/provider-manager";
import { createRedisArmStateStore } from "./arm-state-redis";
import { createRedisDedupStore } from "./dedup-redis";
import { ListenerRegistry } from "./registry";

/**
 * Production wiring for ListenerRegistry. Imports the concrete
 * `RedisDedupStore` factory and the module-level singletons the registry
 * needs. Intentionally kept in a separate file from `registry.ts` so the
 * registry's test file can import the class without pulling `ioredis` into
 * the test runtime.
 */

export function createRegistry(): ListenerRegistry {
  chainProviderManager.setParkedLogStore(
    new FallbackParkedLogStore(createRedisParkedLogStore(), (op, err) => {
      logger.warn(
        `[ParkedLogStore] redis ${op} failed, holding in memory: ${String(err)}`,
      );
    }),
  );
  return new ListenerRegistry({
    providerManager: chainProviderManager,
    dedup: createRedisDedupStore(),
    armStore: createRedisArmStateStore(),
    sqs,
    sqsQueueUrl: SQS_QUEUE_URL,
  });
}
