import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from "@wallpaperdb/test-utils";
import { afterAll, beforeAll, expect, it } from "vitest";
import { NatsConnectionManager } from "../../src/connections/index.js";
import { drivenAdapterIntegrationTests } from "../helpers/tags.js";

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(NatsTesterBuilder)
  .build();
const tester = new Tester().withNats();

beforeAll(() => tester.setup());
afterAll(() => tester.destroy());

it(
  "reports an established NATS connection healthy until the client closes",
  drivenAdapterIntegrationTests,
  async ({ onTestFinished }) => {
    const connection = new NatsConnectionManager({
      natsUrl: tester.nats.config.endpoints.fromHost,
      serviceName: "core-connection-test",
    });
    onTestFinished(() => connection.close());

    const client = await connection.initialize();
    await expect(connection.checkHealth()).resolves.toBe(true);

    await client.close();
    await expect(connection.checkHealth()).resolves.toBe(false);
  }
);
