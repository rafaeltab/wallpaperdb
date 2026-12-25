import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { type BackfillRead, backfillPageSchema, registerBackfillRoute } from "../src/index.js";
import { drivingAdapterUnitTests } from "./helpers/tags.js";

const token = "gateway-backfill-token-of-more-than-32-characters";
const authorization = `Bearer ${token}`;
const profiles = ["a", "b", "c", "d", "e"].map((id, index) => ({
  id,
  revision: index + 1,
  snapshot: { name: `Profile ${id}` },
}));

describe("Backfill route", drivingAdapterUnitTests, () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  function owner(options: { token?: string; read?: BackfillRead } = {}) {
    const app = Fastify();
    apps.push(app);
    registerBackfillRoute(app, {
      collection: "profiles",
      token: "token" in options ? options.token : token,
      read:
        options.read ??
        (async ({ after, limit }) => {
          const rest = profiles.filter(({ id }) => after === undefined || id > after);
          const entities = rest.slice(0, limit);
          const last = entities.at(-1);
          return {
            entities,
            ...(rest.length > limit && last ? { nextCursor: last.id } : {}),
          };
        }),
    });
    return (payload: unknown, headers: Record<string, string> = { authorization }) =>
      app.inject({
        method: "POST",
        url: "/internal/backfill/profiles",
        headers: { "content-type": "application/json", ...headers },
        payload: JSON.stringify(payload),
      });
  }

  it("continues each page after the last entity of the previous one", async () => {
    const request = owner();
    const first = await request({ limit: 2 });
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.json()).toEqual({
      entities: [
        { id: "a", revision: 1, snapshot: { name: "Profile a" } },
        { id: "b", revision: 2, snapshot: { name: "Profile b" } },
      ],
      nextCursor: "b",
    });
    const second = (await request({ limit: 2, cursor: "b" })).json();
    expect(second.entities.map(({ id }: { id: string }) => id)).toEqual(["c", "d"]);
    const last = (await request({ limit: 2, cursor: second.nextCursor })).json();
    expect(last).toEqual({ entities: [{ id: "e", revision: 5, snapshot: { name: "Profile e" } }] });
  });

  it("carries a decimal revision beyond the safe integers of JavaScript unchanged", async () => {
    const entities = [
      { id: "a", revision: "900719925474099301", snapshot: {} },
      { id: "b", revision: "900719925474099302", snapshot: {} },
    ];
    const response = await owner({ read: async () => ({ entities }) })({ limit: 2 });
    expect(response.statusCode).toBe(200);
    expect(backfillPageSchema.parse(response.json())).toEqual({ entities });
  });

  it("continues after a short or empty page until the owner ends the collection", async () => {
    // The owner leaves out `b`, `c` and `d` after it read them.
    const request = owner({
      read: async ({ after }) => {
        if (after === undefined) return { entities: [profiles[0]], nextCursor: "b" };
        return after === "b" ? { entities: [], nextCursor: "d" } : { entities: [profiles[4]] };
      },
    });
    expect((await request({ limit: 2 })).json()).toEqual({
      entities: [profiles[0]],
      nextCursor: "b",
    });
    expect((await request({ limit: 2, cursor: "b" })).json()).toEqual({
      entities: [],
      nextCursor: "d",
    });
    expect((await request({ limit: 2, cursor: "d" })).json()).toEqual({ entities: [profiles[4]] });
  });

  it.each([
    ["no credential", {}],
    ["another credential", { authorization: `Bearer ${"x".repeat(40)}` }],
  ])("refuses %s before it reads anything", async (_case, headers) => {
    let reads = 0;
    const request = owner({
      read: async () => {
        reads++;
        return { entities: [] };
      },
    });
    const response = await request({ limit: 2 }, headers);
    expect(response.statusCode).toBe(401);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(reads).toBe(0);
  });

  it("refuses every call when the owner has no token", async () => {
    const response = await owner({ token: undefined })({ limit: 2 });
    expect(response.statusCode).toBe(401);
  });

  it.each([
    {},
    { limit: 0 },
    { limit: 201 },
    { limit: 1.5 },
    { limit: 2, cursor: "" },
    { limit: 2, cursor: "x".repeat(513) },
    { limit: 2, profile: "a" },
  ])("rejects the invalid request %j", async (payload) => {
    const response = await owner()(payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ status: 400, title: "Invalid request" });
  });

  it("answers a failed read as unavailable without its cause", async () => {
    const response = await owner({
      read: async () => {
        throw new Error("private connection details");
      },
    })({ limit: 2 });
    expect(response.statusCode).toBe(503);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.body).not.toContain("private");
  });

  it.each([
    ["more entities than requested", profiles],
    ["a revision that is not a positive integer", [{ id: "a", revision: 0, snapshot: {} }]],
    ["a decimal revision of zero", [{ id: "a", revision: "0", snapshot: {} }]],
    ["the entity it should continue after", [{ id: "0", revision: 1, snapshot: {} }]],
    [
      "one entity twice",
      [
        { id: "a", revision: 1, snapshot: {} },
        { id: "a", revision: 2, snapshot: {} },
      ],
    ],
  ])("does not serve a page with %s", async (_case, entities) => {
    const response = await owner({ read: async () => ({ entities }) })({ limit: 2, cursor: "0" });
    expect(response.statusCode).toBe(503);
  });

  it("does not serve a page that continues where it started", async () => {
    const response = await owner({
      read: async () => ({ entities: [], nextCursor: "b" }),
    })({ limit: 2, cursor: "b" });
    expect(response.statusCode).toBe(503);
  });

  it("aborts the read when the caller goes away", async () => {
    let started: (signal: AbortSignal) => void = () => {};
    const reading = new Promise<AbortSignal>((resolve) => {
      started = resolve;
    });
    const app = Fastify();
    apps.push(app);
    registerBackfillRoute(app, {
      collection: "profiles",
      token,
      read: async ({ signal }) => {
        started(signal);
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return { entities: [] };
      },
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const caller = new AbortController();
    const response = fetch(`${address}/internal/backfill/profiles`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ limit: 2 }),
      signal: caller.signal,
    });
    const signal = await reading;
    expect(signal.aborted).toBe(false);
    const aborted = new Promise((resolve) =>
      signal.addEventListener("abort", resolve, { once: true })
    );
    caller.abort();
    await expect(response).rejects.toThrow();
    await aborted;
    expect(signal.aborted).toBe(true);
  });
});

describe("Backfill page", drivingAdapterUnitTests, () => {
  it.each([
    { entities: [{ id: "", revision: 1, snapshot: {} }] },
    { entities: [{ id: "a", revision: 9007199254740992, snapshot: {} }] },
    { entities: [{ id: "a", revision: "01", snapshot: {} }] },
    { entities: [{ id: "a", revision: "1.5", snapshot: {} }] },
    { entities: [{ id: "a", revision: "1000000000000000000", snapshot: {} }] },
    { entities: [{ id: "a", revision: 1 }] },
    { entities: [], nextCursor: "" },
    { nextCursor: "a" },
  ])("rejects %j", (page) => {
    expect(backfillPageSchema.safeParse(page).success).toBe(false);
  });
});
