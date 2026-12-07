import { once } from "node:events";
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  RedisTesterBuilder,
} from "@wallpaperdb/test-utils";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  checkRedisHealth,
  closeRedisClient,
  createRedisClient,
  RedisConnection,
  type RedisConfig,
} from "../../src/connections/index.js";
import { drivenAdapterIntegrationTests } from "../helpers/tags.js";

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(RedisTesterBuilder)
  .build();
const tester = new Tester().withRedis();

beforeAll(() => tester.setup());
afterAll(() => tester.destroy());

function redisConfig(): RedisConfig {
  const { host, port } = tester.redis.config;
  return {
    redisEnabled: true,
    redisHost: host.fromHost,
    redisPort: Number(port.fromHost),
  };
}

it(
  "initializes a ready managed Redis client and ends its connection on close",
  drivenAdapterIntegrationTests,
  async ({ onTestFinished }) => {
    const connection = new RedisConnection(redisConfig());
    const client = await connection.initialize();
    onTestFinished(() => client.disconnect());

    await expect(connection.checkHealth()).resolves.toBe(true);

    const ended = once(client, "end", { signal: AbortSignal.timeout(5_000) });
    await Promise.all([ended, connection.close()]);
    expect(connection.isInitialized()).toBe(false);
    await expect(client.ping()).rejects.toThrow();
  }
);

it(
  "creates a ready standalone Redis client and ends its connection on close",
  drivenAdapterIntegrationTests,
  async ({ onTestFinished }) => {
    const client = await createRedisClient(redisConfig());
    onTestFinished(() => client.disconnect());

    await expect(checkRedisHealth(client)).resolves.toBe(true);

    const ended = once(client, "end", { signal: AbortSignal.timeout(5_000) });
    await Promise.all([ended, closeRedisClient(client)]);
    await expect(closeRedisClient(client)).resolves.toBeUndefined();
    await expect(client.ping()).rejects.toThrow();
  }
);

it(
  "honors eager connection and offline queuing options for a standalone Redis client",
  drivenAdapterIntegrationTests,
  async ({ onTestFinished }) => {
    const client = await createRedisClient(redisConfig(), {
      lazyConnect: false,
      enableOfflineQueue: true,
      maxRetriesPerRequest: 0,
    });
    onTestFinished(() => client.disconnect());

    await expect(client.ping()).resolves.toBe("PONG");
    expect(client.options).toMatchObject({
      lazyConnect: false,
      enableOfflineQueue: true,
      maxRetriesPerRequest: 0,
    });
  }
);

it(
  "rejects disabled Redis configuration through either connection API",
  drivenAdapterIntegrationTests,
  async () => {
    const config = { ...redisConfig(), redisEnabled: false };

    await expect(new RedisConnection(config).initialize()).rejects.toThrow("Redis is not enabled");
    await expect(createRedisClient(config)).rejects.toThrow("Redis is not enabled");
  }
);

it(
  "disconnects a managed Redis client when graceful shutdown fails",
  drivenAdapterIntegrationTests,
  async ({ onTestFinished }) => {
    const connection = new RedisConnection(redisConfig());
    const client = await connection.initialize();
    onTestFinished(() => client.disconnect());
    const quit = vi.spyOn(client, "quit").mockRejectedValueOnce(new Error("Redis rejected QUIT"));

    const ended = once(client, "end", { signal: AbortSignal.timeout(5_000) });
    await Promise.all([ended, connection.close()]);

    expect(quit).toHaveBeenCalledOnce();
    expect(connection.isInitialized()).toBe(false);
    await expect(client.ping()).rejects.toThrow();
  }
);
