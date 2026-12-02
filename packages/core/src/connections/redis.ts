import { Redis } from "ioredis";
import type { RedisConfig } from "./types.js";

export interface RedisClientOptions {
  /** Max retries per request (default: 3) */
  maxRetriesPerRequest?: number;
  /** Enable offline queue (default: false for fail-fast) */
  enableOfflineQueue?: boolean;
  /** Use lazy connect (default: true) */
  lazyConnect?: boolean;
}

/**
 * Creates a Redis client with sensible defaults.
 *
 * @example
 * ```typescript
 * import { createRedisClient } from '@wallpaperdb/core/connections';
 *
 * const redis = await createRedisClient({
 *   redisHost: config.redisHost,
 *   redisPort: config.redisPort,
 *   redisPassword: config.redisPassword,
 *   redisEnabled: config.redisEnabled,
 * });
 * ```
 */
export async function createRedisClient(
  config: RedisConfig,
  options: RedisClientOptions = {}
): Promise<Redis> {
  const settings = redisClientSettings(config, options);
  const client = new Redis(settings);

  // Only lazy clients need an explicit connect call.
  if (settings.lazyConnect !== false) await client.connect();
  return client;
}

export function redisClientSettings(config: RedisConfig, options: RedisClientOptions) {
  if (!config.redisEnabled) throw new Error("Redis is not enabled");
  return {
    host: config.redisHost,
    port: config.redisPort,
    password: config.redisPassword,
    maxRetriesPerRequest: options.maxRetriesPerRequest ?? 3,
    enableOfflineQueue: options.enableOfflineQueue ?? false,
    retryStrategy: (times: number) => (times > 3 ? null : Math.min(times * 100, 2000)),
    lazyConnect: options.lazyConnect ?? true,
  };
}

/**
 * Checks if a Redis client is healthy.
 */
export async function checkRedisHealth(client: Redis): Promise<boolean> {
  try {
    await client.ping();
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely closes a Redis client.
 */
export async function closeRedisClient(client: Redis): Promise<void> {
  await shutdownRedisClient(client);
}

const closedStatuses = new Set(["end", "close"]);
const gracefulShutdownStatuses = new Set(["ready", "connecting"]);

export async function shutdownRedisClient(
  client: Redis,
  onFailure?: (error: unknown) => void
): Promise<void> {
  if (closedStatuses.has(client.status)) return;
  try {
    await closeActiveRedisClient(client);
  } catch (error) {
    onFailure?.(error);
    client.disconnect();
  }
}

async function closeActiveRedisClient(client: Redis): Promise<void> {
  if (gracefulShutdownStatuses.has(client.status)) await client.quit();
  else client.disconnect();
}
