import { createConnection, createServer, type Socket } from "node:net";
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from "@wallpaperdb/test-utils";
import { pgTable, serial, text } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPoolHealth, createPool } from "../../src/database.js";
import { DatabaseConnection } from "../../src/database-connection.js";
import { withPostgresClient } from "../../src/postgres.js";
import type { DatabaseConfig } from "../../src/types.js";
import { drivenAdapterIntegrationTests } from "../helpers/tags.js";

// Simple test schema
const testTable = pgTable("test_table", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
});

const testSchema = { testTable };

describe("DatabaseConnection (Integration)", drivenAdapterIntegrationTests, () => {
  let tester: ReturnType<typeof setup>;

  const setup = () => {
    const Tester = createDefaultTesterBuilder()
      .with(DockerTesterBuilder)
      .with(PostgresTesterBuilder)
      .build();

    return new Tester().withPostgres();
  };

  beforeAll(async () => {
    tester = setup();
    await tester.setup();
  }, 60000);

  afterAll(async () => {
    await tester.destroy();
  });

  const createConfig = (): DatabaseConfig => ({
    databaseUrl: tester.postgres.config.connectionStrings.fromHost,
  });

  it("should initialize and connect to real PostgreSQL", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);
    await connection.initialize();

    expect(connection.isInitialized()).toBe(true);
    expect(connection.getClient()).toBeDefined();
    expect(connection.getClient().pool).toBeDefined();
    expect(connection.getClient().db).toBeDefined();

    await connection.close();
    expect(connection.isInitialized()).toBe(false);
  });

  it("should pass health check with valid connection", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);
    await connection.initialize();

    const isHealthy = await connection.checkHealth();
    expect(isHealthy).toBe(true);

    await connection.close();
  });

  it("should fail health check with invalid connection", async () => {
    const config: DatabaseConfig = {
      databaseUrl: "postgresql://invalid:invalid@localhost:9999/invalid",
    };

    const connection = new DatabaseConnection(config, testSchema);

    // Initialize succeeds (pool is created lazily), but health check should fail
    await connection.initialize();

    const isHealthy = await connection.checkHealth();
    expect(isHealthy).toBe(false);

    await connection.close();
  });

  it("should respect pool configuration options", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema, {
      max: 5,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 1000,
    });
    await connection.initialize();

    const client = connection.getClient();
    expect(client.pool.options.max).toBe(5);
    expect(client.pool.options.idleTimeoutMillis).toBe(15000);
    expect(client.pool.options.connectionTimeoutMillis).toBe(1000);

    await connection.close();
  });

  it("should use default pool configuration", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);
    await connection.initialize();

    const client = connection.getClient();
    expect(client.pool.options.max).toBe(20);
    expect(client.pool.options.idleTimeoutMillis).toBe(30000);
    expect(client.pool.options.connectionTimeoutMillis).toBe(2000);

    await connection.close();
  });

  it("should enable OTEL instrumentation by default", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);
    await connection.initialize();

    const client = connection.getClient();

    // OTEL instrumentation is applied via @kubiks/otel-drizzle
    // We can't easily verify it's applied, but we can verify the client still works
    expect(client.db).toBeDefined();
    expect(typeof client.db.select).toBe("function");

    await connection.close();
  });

  it("should allow disabling OTEL instrumentation", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema, {
      enableOtel: false,
    });
    await connection.initialize();

    const client = connection.getClient();

    // Client should still work without OTEL
    expect(client.db).toBeDefined();
    expect(typeof client.db.select).toBe("function");

    await connection.close();
  });

  it("should be idempotent on multiple initialize calls", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);

    const client1 = await connection.initialize();
    const client2 = await connection.initialize();

    expect(client1).toBe(client2); // Same instance
    expect(client1.pool).toBe(client2.pool);
    expect(client1.db).toBe(client2.db);
    expect(connection.isInitialized()).toBe(true);

    await connection.close();
  });

  it("should throw when getClient() called before initialize", () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);

    expect(() => connection.getClient()).toThrow("DatabaseConnection not initialized");
  });

  it("should cleanup properly on close", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);
    await connection.initialize();

    expect(connection.isInitialized()).toBe(true);

    await connection.close();

    expect(connection.isInitialized()).toBe(false);
    expect(() => connection.getClient()).toThrow();
  });

  it("should be safe to call close multiple times", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);
    await connection.initialize();

    await connection.close();
    await connection.close(); // Should not throw

    expect(connection.isInitialized()).toBe(false);
  });

  it("should work with actual database operations", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);
    await connection.initialize();

    try {
      const { db } = connection.getClient();

      // Create table
      await db.execute(`
        CREATE TABLE IF NOT EXISTS test_table (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL
        )
      `);

      // Insert data
      await db.execute(`
        INSERT INTO test_table (name) VALUES ('test')
      `);

      // Query data
      const result = await db.execute(`
        SELECT * FROM test_table WHERE name = 'test'
      `);

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({ name: "test" });
    } finally {
      // Cleanup
      const { db } = connection.getClient();
      await db.execute("DROP TABLE IF EXISTS test_table");
      await connection.close();
    }
  });

  it("should preserve schema type safety", async () => {
    const config = createConfig();

    // This test verifies type safety at compile time
    // If it compiles, type safety is preserved
    const connection = new DatabaseConnection(config, testSchema);
    await connection.initialize();

    const { db } = connection.getClient();

    // TypeScript should know about testTable from the schema
    expect(db).toBeDefined();

    await connection.close();
  });

  it("should allow re-initialization after close", async () => {
    const config = createConfig();

    const connection = new DatabaseConnection(config, testSchema);

    // First lifecycle
    await connection.initialize();
    expect(connection.isInitialized()).toBe(true);
    await connection.close();
    expect(connection.isInitialized()).toBe(false);

    // Second lifecycle
    await connection.initialize();
    expect(connection.isInitialized()).toBe(true);

    const { db } = connection.getClient();
    expect(db).toBeDefined();

    await connection.close();
  });

  it("releases the checked-out client when checkPoolHealth fails during a query", async () => {
    const upstream = new URL(createConfig().databaseUrl);
    const admin = new Pool({ connectionString: createConfig().databaseUrl });
    const proxy = await terminateOnSelectOneProxy(
      upstream.hostname,
      Number(upstream.port),
      admin,
      "connections-pool-health-test"
    );
    const proxiedUrl = new URL(createConfig().databaseUrl);
    proxiedUrl.hostname = "127.0.0.1";
    proxiedUrl.port = String(proxy.port);
    const pool = createPool(
      { databaseUrl: proxiedUrl.toString() },
      { max: 1, connectionTimeoutMillis: 300 }
    );
    pool.on("error", () => {});
    try {
      // Warm one connection so the proxy knows which backend to terminate on the next SELECT 1.
      expect(await checkPoolHealth(pool)).toBe(true);
      proxy.arm();
      expect(await checkPoolHealth(pool)).toBe(false);
      // If the client was leaked or returned dead to the max:1 pool, this fails or times out.
      expect(await checkPoolHealth(pool)).toBe(true);
    } finally {
      await proxy.close();
      await pool.end();
      await admin.end();
    }
  });

  it("releases the checked-out client when DatabaseConnection.checkHealth fails during a query", async () => {
    const upstream = new URL(createConfig().databaseUrl);
    const admin = new Pool({ connectionString: createConfig().databaseUrl });
    const proxy = await terminateOnSelectOneProxy(
      upstream.hostname,
      Number(upstream.port),
      admin,
      "connections-db-health-test"
    );
    const proxiedUrl = new URL(createConfig().databaseUrl);
    proxiedUrl.hostname = "127.0.0.1";
    proxiedUrl.port = String(proxy.port);
    const connection = new DatabaseConnection({ databaseUrl: proxiedUrl.toString() }, testSchema, {
      max: 1,
      connectionTimeoutMillis: 300,
    });
    await connection.initialize();
    connection.getClient().pool.on("error", () => {});
    try {
      expect(await connection.checkHealth()).toBe(true);
      proxy.arm();
      expect(await connection.checkHealth()).toBe(false);
      expect(await connection.checkHealth()).toBe(true);
    } finally {
      await proxy.close();
      await connection.close();
      await admin.end();
    }
  });

  it("discards a connection terminated during an active query and keeps it after ordinary SQL errors", async () => {
    const admin = new Pool({ connectionString: createConfig().databaseUrl });
    const pool = createPool(createConfig(), { max: 1 });
    pool.on("error", () => {});
    try {
      const readPid = () =>
        withPostgresClient(pool, async (client) => {
          const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          return rows[0]?.pid;
        });

      const initialPid = await readPid();
      expect(initialPid).toBeTypeOf("number");

      // Ordinary SQL error and caller error keep the same healthy backend pid.
      await expect(
        withPostgresClient(pool, (client) => client.query("SELECT 1 / 0"))
      ).rejects.toThrow();
      expect(await readPid()).toBe(initialPid);

      await expect(
        withPostgresClient(pool, async () => {
          throw new Error("caller validation error");
        })
      ).rejects.toThrow("caller validation error");
      expect(await readPid()).toBe(initialPid);

      // Terminating the backend during an active query discards the dying client immediately.
      const pending = withPostgresClient(pool, (client) =>
        client.query("SELECT pg_sleep(60)")
      ).then(
        () => "completed",
        () => "failed"
      );
      await expect
        .poll(async () => {
          const { rows } = await admin.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND query = 'SELECT pg_sleep(60)'",
            [initialPid]
          );
          return rows[0]?.count;
        })
        .toBe(1);
      await admin.query("SELECT pg_terminate_backend($1)", [initialPid]);
      expect(await pending).toBe("failed");

      const recoveredPid = await readPid();
      expect(recoveredPid).toBeTypeOf("number");
      expect(recoveredPid).not.toBe(initialPid);
    } finally {
      await pool.end();
      await admin.end();
    }
  });

  it("pins the pg client internal fields relied on to detect unusable connections", async () => {
    const admin = new Pool({ connectionString: createConfig().databaseUrl });
    const pool = createPool(createConfig(), { max: 2 });
    pool.on("error", () => {});
    try {
      // 1. Live client exposes every relied-on boolean field with healthy initial values.
      const live = await pool.connect();
      let terminated = false;
      live.on("error", () => {
        terminated = true;
      });
      try {
        const { rows } = await live.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        const pid = rows[0]?.pid;
        expect(Reflect.get(live, "_queryable")).toBe(true);
        expect(Reflect.get(live, "_ending")).toBe(false);
        expect(Reflect.get(live, "_ended")).toBe(false);
        expect(Reflect.get(live, "_connectionError")).toBe(false);
        const connection: unknown = Reflect.get(live, "connection");
        const stream: unknown =
          typeof connection === "object" && connection !== null
            ? Reflect.get(connection, "stream")
            : undefined;
        expect(Reflect.get(stream as object, "destroyed")).toBe(false);
        expect(Reflect.get(stream as object, "readableEnded")).toBe(false);
        expect(Reflect.get(stream as object, "writableEnded")).toBe(false);

        // 2. Terminating the backend flips _queryable, _ended, and stream end/destroyed flags.
        await admin.query("SELECT pg_terminate_backend($1)", [pid]);
        await expect.poll(() => terminated).toBe(true);
        await expect.poll(() => Reflect.get(live, "_ended")).toBe(true);
        expect(Reflect.get(live, "_queryable")).toBe(false);
        expect(
          Reflect.get(stream as object, "destroyed") === true ||
            Reflect.get(stream as object, "readableEnded") === true
        ).toBe(true);
      } finally {
        live.release(true);
      }

      // 3. Ending a client flips _ending to true.
      const closing = await pool.connect();
      closing.on("error", () => {});
      closing.release(true);
      expect(Reflect.get(closing, "_ending")).toBe(true);
    } finally {
      await pool.end();
      await admin.end();
    }
  });
});

/** Delays a SELECT 1 frame just long enough for Postgres to terminate the backend with 57P01. */
async function terminateOnSelectOneProxy(host: string, port: number, admin: Pool, _label: string) {
  let armed = false;
  const sockets = new Set<Socket>();
  const server = createServer((incoming) => {
    const outgoing = createConnection({ host, port });
    sockets.add(incoming);
    sockets.add(outgoing);
    incoming.on("data", (chunk) => {
      if (armed && chunk.toString("utf8").includes("SELECT 1")) {
        armed = false;
        void admin
          .query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database()"
          )
          .then(() => {
            if (!outgoing.destroyed) outgoing.write(chunk);
          })
          .catch(() => {
            if (!outgoing.destroyed) outgoing.write(chunk);
          });
        return;
      }
      if (!outgoing.destroyed) outgoing.write(chunk);
    });
    outgoing.pipe(incoming);
    incoming.on("error", () => outgoing.destroy());
    outgoing.on("error", () => incoming.destroy());
    incoming.on("close", () => {
      sockets.delete(incoming);
      outgoing.destroy();
    });
    outgoing.on("close", () => {
      sockets.delete(outgoing);
      incoming.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Proxy did not bind a TCP port");
  return {
    port: address.port,
    arm: () => {
      armed = true;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    },
  };
}
