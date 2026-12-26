import { EventEmitter } from "node:events";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { isUnusablePostgresClient, withPostgresClient } from "../src/postgres.js";
import { functionalDetailTests } from "./helpers/tags.js";

function fakeClient(overrides: Record<string, unknown> = {}) {
  const emitter = new EventEmitter();
  const release = vi.fn();
  const client = Object.assign(emitter, {
    _queryable: true,
    _ending: false,
    _ended: false,
    _connectionError: false,
    connection: { stream: { destroyed: false, readableEnded: false, writableEnded: false } },
    release,
    ...overrides,
  });
  return { client: client as unknown as PoolClient, release, emitter };
}

describe("isUnusablePostgresClient", functionalDetailTests, () => {
  it("reports healthy clients and ordinary SQL or caller errors as reusable", () => {
    const { client } = fakeClient();
    expect(isUnusablePostgresClient(client)).toBe(false);
    expect(isUnusablePostgresClient(client, null)).toBe(false);
    expect(isUnusablePostgresClient(client, "non-object")).toBe(false);
    expect(
      isUnusablePostgresClient(client, { severity: "ERROR", code: "23505", message: "duplicate" })
    ).toBe(false);
    expect(
      isUnusablePostgresClient(client, { severity: "ERROR", code: "22012", message: "div zero" })
    ).toBe(false);
    expect(
      isUnusablePostgresClient(client, { severity: "ERROR", code: "57014", message: "canceled" })
    ).toBe(false);
    expect(isUnusablePostgresClient(client, new Error("caller domain failure"))).toBe(false);
  });

  it("detects unusable pg client and underlying socket state without matching error text", () => {
    expect(isUnusablePostgresClient(fakeClient({ _queryable: false }).client)).toBe(true);
    expect(isUnusablePostgresClient(fakeClient({ _ending: true }).client)).toBe(true);
    expect(isUnusablePostgresClient(fakeClient({ _ended: true }).client)).toBe(true);
    expect(isUnusablePostgresClient(fakeClient({ _connectionError: true }).client)).toBe(true);
    expect(
      isUnusablePostgresClient(
        fakeClient({
          connection: { stream: { destroyed: true, readableEnded: false, writableEnded: false } },
        }).client
      )
    ).toBe(true);
    expect(
      isUnusablePostgresClient(
        fakeClient({
          connection: { stream: { destroyed: false, readableEnded: true, writableEnded: false } },
        }).client
      )
    ).toBe(true);
    expect(
      isUnusablePostgresClient(
        fakeClient({
          connection: { stream: { destroyed: false, readableEnded: false, writableEnded: true } },
        }).client
      )
    ).toBe(true);
  });

  it("detects FATAL/PANIC severities, connection SQLSTATEs, socket codes, and Query read timeout", () => {
    const { client } = fakeClient();
    expect(isUnusablePostgresClient(client, { severity: "FATAL", code: "57P01" })).toBe(true);
    expect(isUnusablePostgresClient(client, { severity: "PANIC" })).toBe(true);
    expect(isUnusablePostgresClient(client, { code: "08006" })).toBe(true);
    expect(isUnusablePostgresClient(client, { code: "57P02" })).toBe(true);
    expect(isUnusablePostgresClient(client, { code: "57P03" })).toBe(true);
    expect(isUnusablePostgresClient(client, { code: "ECONNRESET" })).toBe(true);
    expect(isUnusablePostgresClient(client, { code: "ERR_STREAM_WRITE_AFTER_END" })).toBe(true);
    expect(isUnusablePostgresClient(client, new Error("Query read timeout"))).toBe(true);
  });

  it("walks wrapped cause chains and stops on cyclic causes", () => {
    const { client } = fakeClient();
    const wrapped = new Error("Failed query", {
      cause: Object.assign(new Error("admin shutdown"), { code: "57P01" }),
    });
    expect(isUnusablePostgresClient(client, wrapped)).toBe(true);

    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(isUnusablePostgresClient(client, cyclic)).toBe(false);
  });

  it("fails closed when pg private client fields are missing on a non-SQL error", () => {
    const unknownClient = {} as unknown as PoolClient;
    // Happy path (no error) and structured recoverable SQL errors remain reusable.
    expect(isUnusablePostgresClient(unknownClient)).toBe(false);
    expect(
      isUnusablePostgresClient(unknownClient, {
        severity: "ERROR",
        code: "23505",
        message: "duplicate key",
      })
    ).toBe(false);
    // Unknown/unstructured errors discard rather than silently reusing a possibly dead client.
    expect(
      isUnusablePostgresClient(unknownClient, new Error("Connection terminated unexpectedly"))
    ).toBe(true);
    expect(isUnusablePostgresClient(unknownClient, { severity: "FATAL", code: "57P01" })).toBe(
      true
    );
  });
});

describe("withPostgresClient", functionalDetailTests, () => {
  it("rejects immediately when the signal is already aborted without checking out a client", async () => {
    const connect = vi.fn();
    const pool = { connect } as unknown as Pool;
    const controller = new AbortController();
    controller.abort(new Error("already stopped"));

    await expect(
      withPostgresClient(pool, async () => "ok", { signal: controller.signal })
    ).rejects.toThrow("already stopped");
    await expect(
      withPostgresClient(pool, async () => "ok", {
        signal: controller.signal,
        onAborted: () => new Error("custom cancelled"),
      })
    ).rejects.toThrow("custom cancelled");
    expect(connect).not.toHaveBeenCalled();
  });

  it("discards the client if the signal aborts while pool.connect is resolving", async () => {
    const { client, release } = fakeClient();
    const controller = new AbortController();
    const pool = {
      connect: async () => {
        controller.abort(new Error("aborted during connect"));
        return client;
      },
    } as unknown as Pool;

    await expect(
      withPostgresClient(pool, async () => "ok", { signal: controller.signal })
    ).rejects.toThrow("aborted during connect");
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(true);
  });

  it("removes its error listener only after release and honours failOnConnectionError", async () => {
    const events: string[] = [];
    const { client, emitter } = fakeClient();
    client.release = vi.fn((discard?: boolean | Error) => {
      events.push(`release:${String(discard)}:listeners=${emitter.listenerCount("error")}`);
    });
    const pool = { connect: async () => client } as unknown as Pool;

    await expect(
      withPostgresClient(
        pool,
        async () => {
          emitter.emit("error", new Error("socket lost"));
          return "done";
        },
        { failOnConnectionError: true }
      )
    ).rejects.toThrow("socket lost");

    expect(events).toEqual(["release:true:listeners=1"]);
    expect(emitter.listenerCount("error")).toBe(0);
  });
});
