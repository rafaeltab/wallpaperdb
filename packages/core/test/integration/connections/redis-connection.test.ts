import { once } from "node:events";
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  RedisTesterBuilder,
} from "@wallpaperdb/test-utils";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  checkRedisHealth,
  closeRedisClient,
  createRedisClient,
  RedisConnection,
  type RedisConfig,
} from "../../../src/connections/index.js";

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

it("initializes a ready managed Redis client and ends its connection on close", async ({
  onTestFinished,
}) => {
  const connection = new RedisConnection(redisConfig());
  const client = await connection.initialize();
  onTestFinished(() => client.disconnect());

  await expect(connection.checkHealth()).resolves.toBe(true);

  const ended = once(client, "end", { signal: AbortSignal.timeout(5_000) });
  await Promise.all([ended, connection.close()]);
  expect(connection.isInitialized()).toBe(false);
  await expect(client.ping()).rejects.toThrow();
});

it("creates a ready standalone Redis client and ends its connection on close", async ({
  onTestFinished,
}) => {
  const client = await createRedisClient(redisConfig());
  onTestFinished(() => client.disconnect());

  await expect(checkRedisHealth(client)).resolves.toBe(true);

  const ended = once(client, "end", { signal: AbortSignal.timeout(5_000) });
  await Promise.all([ended, closeRedisClient(client)]);
  await expect(client.ping()).rejects.toThrow();
});
