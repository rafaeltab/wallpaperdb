import Fastify from "fastify";
import { expect, it } from "vitest";
import { OpenSearchConnection } from "../../src/connections/index.js";
import { drivenAdapterIntegrationTests } from "../helpers/tags.js";

it(
  "retries initialization and authenticates each ping",
  drivenAdapterIntegrationTests,
  async ({ onTestFinished }) => {
    const search = Fastify();
    onTestFinished(() => search.close());
    const authorizationHeaders: (string | undefined)[] = [];
    search.head("/", (request, reply) => {
      authorizationHeaders.push(request.headers.authorization);
      return reply.code(authorizationHeaders.length === 1 ? 401 : 200).send();
    });
    const opensearchUrl = await search.listen({ host: "127.0.0.1", port: 0 });
    const connection = new OpenSearchConnection(
      { opensearchUrl, opensearchUsername: "test-user", opensearchPassword: "test-password" },
      { retries: 2, retryDelay: 0 }
    );
    onTestFinished(() => connection.close());

    await connection.initialize();

    const basicAuth = `Basic ${Buffer.from("test-user:test-password").toString("base64")}`;
    expect(authorizationHeaders).toEqual([basicAuth, basicAuth]);
    expect(connection.isInitialized()).toBe(true);
  }
);

it(
  "leaves the connection uninitialized after the final failed ping",
  drivenAdapterIntegrationTests,
  async ({ onTestFinished }) => {
    const search = Fastify({ forceCloseConnections: true });
    onTestFinished(() => search.close());
    let pings = 0;
    search.head("/", (_request, reply) => {
      pings++;
      return reply.code(401).send();
    });
    const opensearchUrl = await search.listen({ host: "127.0.0.1", port: 0 });
    const connection = new OpenSearchConnection({ opensearchUrl }, { retries: 3, retryDelay: 0 });
    onTestFinished(() => connection.close());

    await expect(connection.initialize()).rejects.toMatchObject({ statusCode: 401 });

    expect(pings).toBe(3);
    expect(connection.isInitialized()).toBe(false);
  }
);
