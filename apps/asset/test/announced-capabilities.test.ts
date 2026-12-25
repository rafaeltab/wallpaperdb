import { randomUUID } from 'node:crypto';
import { ManagedRuntime } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { announcedCapabilitiesPostgresLayer } from '../src/adapters/announcements/index.js';
import { publishedOutboxLayer } from '../src/adapters/retention/index.js';
import { AnnouncedCapabilities } from '../src/capabilities/announcements/index.js';
import { LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import { PublishedOutbox } from '../src/capabilities/retention/index.js';
import { type Population, populations } from './fixtures/reannouncement.js';
import { migrateAsset } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let databases: Awaited<ReturnType<typeof populations>>;
beforeAll(async () => {
  databases = await populations();
}, 60000);
afterAll(async () => {
  await databases?.stop();
});

const add = { operation: 'add' } as const;
const narrow = { renditionLimits: { maxWidth: 1111 } };
type Page = Partial<Parameters<AnnouncedCapabilities['Service']['list']>[0]>;

/** Gives a test one population of Assets and the listing over it. */
const withListing = (
  test: (
    context: Population & {
      list: (page?: Page) => Promise<{ snapshot: { assetId: string }; announcedAt: string }[]>;
      snapshots: () => Promise<unknown[]>;
    }
  ) => Promise<void>
) =>
  databases.use(async (population) => {
    const runtime = ManagedRuntime.make(
      announcedCapabilitiesPostgresLayer({ databaseUrl: population.databaseUrl })
    );
    const list = async (page: Page = {}) => [
      ...(await runtime.runPromise(
        AnnouncedCapabilities.use((port) =>
          port.list({ assetType: 'wallpaper', after: undefined, limit: 100, ...page })
        )
      )),
    ];
    try {
      await test({
        ...population,
        list,
        snapshots: async () => (await list()).map(({ snapshot }) => snapshot),
      });
    } finally {
      await runtime.dispose();
    }
  });

/** Publishes every waiting announcement and lets the retention remove it. */
async function pruneAnnouncements({ pool, databaseUrl }: Population) {
  await pool.query("UPDATE capability_announcements SET status = 'published'");
  const retention = ManagedRuntime.make(publishedOutboxLayer({ databaseUrl }));
  try {
    await retention.runPromise(
      PublishedOutbox.use((outbox) => outbox.prune(new Date(Date.now() + 60_000)))
    );
  } finally {
    await retention.dispose();
  }
  const { rows } = await pool.query('SELECT 1 FROM capability_announcements');
  expect(rows).toHaveLength(0);
}

describe('listing what Asset announced last', drivenAdapterIntegrationTests, () => {
  it('follows every announcement and keeps it after its event was pruned', () =>
    withListing(async (population) => {
      const process = await population.start();
      const id = await process.create();
      await process.sources.accept(id, 'one', add, '0');
      expect(await population.snapshots()).toEqual(await process.announced(id));
      await process.inspect();
      const [announcement] = (await process.pending(id)).slice(-1);
      const newest = (await process.announced(id)).at(-1);
      expect(announcement?.snapshot).not.toEqual(newest);
      expect(await population.snapshots()).toEqual([newest]);
      const { rows } = await population.pool.query(
        'SELECT announced_at FROM capability_announcements ORDER BY position DESC LIMIT 1'
      );
      await pruneAnnouncements(population);
      expect(await population.list()).toEqual([
        { snapshot: newest, announcedAt: rows[0].announced_at.toISOString() },
      ]);
    }));

  it('never pairs changed content with the revision announced before the change', () =>
    withListing(async ({ start, snapshots }) => {
      const before = await start();
      const id = await before.createInspected();
      const announced = (await before.announced(id)).at(-1);

      const narrowed = await start(narrow);
      const live = await narrowed.read(id);
      expect(live).toMatchObject({ revision: announced?.revision, limits: [{ maxWidth: 1111 }] });
      expect(live).not.toEqual(announced);
      expect(await snapshots()).toEqual([announced]);

      // Undone before the pass reached the Asset, so no later event would correct a mistake.
      const restored = await start();
      await restored.finish();
      expect((await restored.announced(id)).at(-1)).toEqual(announced);
      expect(await snapshots()).toEqual([announced]);
    }));

  it('advances with the pass that announces changed support', () =>
    withListing(async ({ start, snapshots }) => {
      const id = await (await start()).createInspected();
      const narrowed = await start(narrow);
      await narrowed.finish();
      expect(await snapshots()).toEqual([await narrowed.read(id)]);
      expect(await snapshots()).toEqual((await narrowed.announced(id)).slice(-1));
    }));

  it('keeps the last announcement while a change waits for the current support', () =>
    withListing(async ({ start, snapshots }) => {
      const outdated = await start();
      const id = await outdated.createInspected();
      const current = await start(narrow);
      await current.finish();
      const announced = (await current.announced(id)).at(-1);
      await outdated.sources.accept(id, 'unannounced', add, '1');
      expect((await outdated.read(id))?.revision).not.toBe(announced?.revision);
      expect(await snapshots()).toEqual([announced]);
    }));

  it('ends deleted Assets, also those that an Owner erasure deleted', () =>
    withListing(async (population) => {
      const process = await population.start();
      const deleted = await process.createInspected();
      const neverAnnounced = await process.create();
      const erased = await process.createInspected();
      await process.delete(deleted);
      await process.delete(neverAnnounced);
      await process.runtime.runPromise(
        LifecycleStore.use((store) =>
          store.accept({
            revision: 'revision-1',
            applicationId: 'user',
            canonical: 'erase',
            correlation: { commandId: randomUUID(), applicationReference: '' },
            decision: {
              kind: 'erase-owner',
              owner: { namespace: 'clerk', subject: 'owner' },
              fencedUntil: new Date(Date.now() + 60_000),
            },
            context: { occurrence: { source: 'https://test/user', id: 'erase' } },
          })
        )
      );
      const ids = [deleted, neverAnnounced, erased];
      const announced = await Promise.all(
        ids.map(async (id) => (await process.announced(id)).at(-1))
      );
      expect(announced).toEqual(
        ids.map((assetId) => expect.objectContaining({ assetId, terminal: true }))
      );
      await pruneAnnouncements(population);
      const listed = await population.snapshots();
      expect(listed).toHaveLength(3);
      expect(listed).toEqual(expect.arrayContaining(announced));
    }));

  it('leaves out Assets that announced nothing and Assets of another type', () =>
    withListing(async ({ start, pool, list }) => {
      const process = await start();
      await process.create();
      const proposed = await process.create();
      await process.sources.prepare(proposed, 'never accepted', add, '0');
      const picture = await process.createInspected();
      await pool.query("UPDATE owned_assets SET asset_type = 'picture' WHERE id = $1", [picture]);
      expect(await list()).toEqual([]);
      expect(
        (await list({ assetType: 'picture' })).map(({ snapshot }) => snapshot.assetId)
      ).toEqual([picture]);
    }));

  it('continues each page after the last Asset, in one order', () =>
    withListing(async ({ start, list }) => {
      const process = await start();
      for (let index = 0; index < 5; index++)
        await process.sources.accept(await process.create(), `source ${index}`, add, '0');
      const ids = (listed: Awaited<ReturnType<typeof list>>) =>
        listed.map(({ snapshot }) => snapshot.assetId);
      const all = ids(await list());
      expect(new Set(all).size).toBe(5);
      const pages: string[][] = [];
      let after: string | undefined;
      do {
        pages.push(ids(await list({ after, limit: 2 })));
        after = pages.at(-1)?.at(-1);
      } while (after !== undefined);
      expect(pages).toEqual([all.slice(0, 2), all.slice(2, 4), all.slice(4), []]);
    }));
});

it(
  'fills the listing on upgrade and announces the Assets it knows nothing about again',
  drivenAdapterIntegrationTests,
  () =>
    withListing(async (population) => {
      const { pool, start, snapshots } = population;
      const old = await start();
      const [forgotten, forgottenEnd] = [await old.createInspected(), await old.createInspected()];
      await old.delete(forgottenEnd);
      await pruneAnnouncements(population);
      const known = await old.createInspected();
      const ended = await old.createInspected();
      await old.delete(ended);
      const unannounced = await old.create();
      await old.sources.prepare(unannounced, 'never accepted', add, '0');
      const before = await old.read(forgotten);
      await pool.query('DROP TABLE announced_capabilities');
      await pool.query(
        'DELETE FROM drizzle.__drizzle_migrations WHERE id = (SELECT max(id) FROM drizzle.__drizzle_migrations)'
      );

      await migrateAsset(pool);
      const terminal = (assetId: string) => expect.objectContaining({ assetId, terminal: true });
      const last = async (id: string) => (await old.announced(id)).at(-1);
      const filled = await snapshots();
      expect(filled).toHaveLength(3);
      expect(filled).toEqual(
        expect.arrayContaining([await last(known), await last(ended), terminal(forgottenEnd)])
      );

      await old.finish();
      const again = await last(forgotten);
      expect(again).toEqual(await old.read(forgotten));
      expect(BigInt(again?.revision ?? 0)).toBeGreaterThan(BigInt(before?.revision ?? 0));
      expect(await snapshots()).toHaveLength(4);
      expect(await snapshots()).toContainEqual(again);
      expect(await old.announced(known)).toHaveLength(2);
      expect(await old.announced(unannounced)).toEqual([]);
    })
);
