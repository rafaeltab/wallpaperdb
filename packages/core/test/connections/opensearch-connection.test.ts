import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { OpenSearchConnection } from "../../src/connections/index.js";
import { drivenAdapterIntegrationTests } from "../helpers/tags.js";

function createSelfSignedCertificate(): { key: string; cert: string } {
  const directory = mkdtempSync(join(tmpdir(), "opensearch-tls-"));
  const keyPath = join(directory, "key.pem");
  const certPath = join(directory, "cert.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "pipe" }
    );
    return {
      key: readFileSync(keyPath, "utf8"),
      cert: readFileSync(certPath, "utf8"),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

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

it(
  "rejects self-signed HTTPS certificates by default even when NODE_ENV is test",
  drivenAdapterIntegrationTests,
  async ({ onTestFinished }) => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    onTestFinished(() => {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    });

    const search = Fastify({ https: createSelfSignedCertificate(), forceCloseConnections: true });
    onTestFinished(() => search.close());
    let pings = 0;
    search.head("/", (_request, reply) => {
      pings++;
      return reply.code(200).send();
    });
    const opensearchUrl = await search.listen({ host: "127.0.0.1", port: 0 });
    const connection = new OpenSearchConnection({ opensearchUrl }, { retries: 1, retryDelay: 0 });
    onTestFinished(() => connection.close());

    await expect(connection.initialize()).rejects.toThrow(/self-signed certificate/i);
    expect(pings).toBe(0);
    expect(connection.isInitialized()).toBe(false);
  }
);

it(
  "accepts self-signed HTTPS certificates when rejectUnauthorized is false",
  drivenAdapterIntegrationTests,
  async ({ onTestFinished }) => {
    const search = Fastify({ https: createSelfSignedCertificate(), forceCloseConnections: true });
    onTestFinished(() => search.close());
    search.head("/", (_request, reply) => reply.code(200).send());
    const opensearchUrl = await search.listen({ host: "127.0.0.1", port: 0 });
    const connection = new OpenSearchConnection(
      { opensearchUrl },
      { rejectUnauthorized: false, retries: 1, retryDelay: 0 }
    );
    onTestFinished(() => connection.close());

    await connection.initialize();
    expect(connection.isInitialized()).toBe(true);
  }
);
