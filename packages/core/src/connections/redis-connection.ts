import { Redis } from "ioredis";
import { BaseConnection } from "./base/base-connection.js";
import { redisClientSettings, shutdownRedisClient } from "./redis.js";
import type { RedisConfig } from "./types.js";

export interface RedisConnectionOptions {
  /** Max retries per request (default: 3) */
  maxRetriesPerRequest?: number;
  /** Enable offline queue (default: false for fail-fast) */
  enableOfflineQueue?: boolean;
  /** Use lazy connect (default: true) */
  lazyConnect?: boolean;
}

/**
 * Redis connection manager.
 * Extends BaseConnection to provide lifecycle management for Redis client.
 *
 * @example
 * ```typescript
 * const connection = new RedisConnection(config);
 * await connection.initialize();
 *
 * const client = connection.getClient();
 * await client.set('key', 'value');
 *
 * await connection.close();
 * ```
 */
export class RedisConnection extends BaseConnection<Redis, RedisConfig> {
  constructor(
    config: RedisConfig,
    private readonly options: RedisConnectionOptions = {}
  ) {
    super(config);
  }

  protected async createClient(): Promise<Redis> {
    const settings = redisClientSettings(this.config, this.options);
    console.log(`Connecting to Redis at '${this.config.redisHost}:${this.config.redisPort}'`);

    const client = new Redis(settings);

    client.on("error", (err) => {
      console.error("Redis connection error:", err);
    });

    client.on("connect", () => {
      console.log("Redis connected successfully");
    });

    client.on("close", () => {
      console.log("Redis connection closed");
    });

    // Explicitly connect since we use lazyConnect: true by default
    if (settings.lazyConnect !== false) {
      await client.connect();
    }

    return client;
  }

  protected async closeClient(client: Redis): Promise<void> {
    await shutdownRedisClient(client, (error) => {
      console.warn("Redis quit failed, forcing disconnect:", error);
    });
  }

  /**
   * Check Redis connection health by pinging the server.
   *
   * @returns true if ping succeeds, false otherwise
   */
  async checkHealth(): Promise<boolean> {
    try {
      await this.getClient().ping();
      return true;
    } catch (error) {
      console.error("Redis health check failed:", error);
      return false;
    }
  }
}
