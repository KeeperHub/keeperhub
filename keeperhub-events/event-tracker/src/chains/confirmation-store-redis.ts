import { Redis } from "ioredis";
import {
  NODE_ENV,
  REDIS_HOST,
  REDIS_PASSWORD,
  REDIS_PORT,
} from "../../lib/config/environment";
import { logger } from "../../lib/utils/logger";
import type { ParkedLog, ParkedLogStore } from "./confirmation-gate";

/**
 * Parked logs survive a restart here. Per chain: a sorted set of keys scored
 * by block number, and a hash of key to entry. Split from
 * confirmation-gate.ts so tests do not load ioredis.
 */

/** Reset on every write, so a chain whose listeners all went away is cleaned up. */
const PARKED_KEY_TTL_SECONDS = 24 * 60 * 60;

function indexKey(chainId: number): string {
  return `${NODE_ENV}:parked_logs:${chainId}:index`;
}

function dataKey(chainId: number): string {
  return `${NODE_ENV}:parked_logs:${chainId}:data`;
}

export class RedisParkedLogStore implements ParkedLogStore {
  constructor(private readonly redis: Redis) {}

  async add(chainId: number, entry: ParkedLog): Promise<void> {
    await this.redis
      .multi()
      .zadd(indexKey(chainId), entry.blockNumber, entry.key)
      .hsetnx(dataKey(chainId), entry.key, JSON.stringify(entry))
      .expire(indexKey(chainId), PARKED_KEY_TTL_SECONDS)
      .expire(dataKey(chainId), PARKED_KEY_TTL_SECONDS)
      .exec();
  }

  async due(
    chainId: number,
    upToBlock: number,
    limit: number,
  ): Promise<ParkedLog[]> {
    const keys = await this.redis.zrangebyscore(
      indexKey(chainId),
      "-inf",
      upToBlock,
      "LIMIT",
      0,
      limit,
    );
    if (keys.length === 0) {
      return [];
    }
    const values = await this.redis.hmget(dataKey(chainId), ...keys);
    const entries: ParkedLog[] = [];
    const missing: string[] = [];
    for (const [i, value] of values.entries()) {
      if (value === null) {
        missing.push(keys[i]);
        continue;
      }
      try {
        entries.push(JSON.parse(value) as ParkedLog);
      } catch (err) {
        logger.warn(
          `[ParkedLogStore] chain=${chainId} dropping unreadable entry: ${String(err)}`,
        );
        missing.push(keys[i]);
      }
    }
    if (missing.length > 0) {
      await this.remove(chainId, missing);
    }
    return entries;
  }

  async remove(chainId: number, keys: string[]): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    await this.redis
      .multi()
      .zrem(indexKey(chainId), ...keys)
      .hdel(dataKey(chainId), ...keys)
      .exec();
  }
}

export function createRedisParkedLogStore(): RedisParkedLogStore {
  const redis = new Redis({
    host: REDIS_HOST,
    port: REDIS_PORT,
    ...(REDIS_PASSWORD && { password: REDIS_PASSWORD }),
  });
  return new RedisParkedLogStore(redis);
}
