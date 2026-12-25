import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { AssetCapabilitiesSchema } from '@wallpaperdb/events/schemas';
import { Effect } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnnouncementOutboxPort } from '../src/capabilities/announcements/index.js';
import { InspectionStore } from '../src/capabilities/inspection/index.js';
import { SourceStore } from '../src/capabilities/sources/index.js';
import { announcementContext, announcingAssets } from './fixtures/announcements.js';
import { activateAs } from './fixtures/authority.js';
import { markQualifiedBuild } from './fixtures/hdr-tools.js';
import { sourceOwner } from './fixtures/sources-harness.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let closePool: (() => Promise<void>) | undefined;
let assets: Awaited<ReturnType<typeof announcingAssets>>;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  ({ pool, close: closePool } = openPool(container.getConnectionUri()));
  await migrateAsset(pool);
  await activateAs(container, 'revision-1');
  assets = await announcingAssets(pool, container.getConnectionUri());
}, 60000);
afterAll(async () => {
  await assets?.close();
  await closePool?.();
  await container?.stop();
});

const add = { operation: 'add' } as const;
/** Runs one change and returns the only snapshot it announced. */
async function announcedBy(assetId: string, change: () => Promise<unknown>) {
  const before = await assets.announced(assetId);
  await change();
  const after = await assets.announced(assetId);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after).toHaveLength(before.length + 1);
  const snapshot = after.at(-1);
  if (!snapshot) throw new Error('Expected an announcement');
  expect(AssetCapabilitiesSchema.parse(snapshot)).toEqual(snapshot);
  expect(BigInt(snapshot.revision)).toBeGreaterThan(BigInt(before.at(-1)?.revision ?? '0'));
  return snapshot;
}

describe('announcing what an Asset can deliver', drivenAdapterIntegrationTests, () => {
  it('announces every listed change once, equal to the read at the same revision', async () => {
    const id = await assets.create();
    const unchanged = async (change: () => Promise<unknown>) => {
      const snapshot = await announcedBy(id, change);
      expect(snapshot).toEqual(await assets.read(id));
      return snapshot;
    };
    const accept =
      (content: string, intent: Parameters<typeof assets.sources.accept>[2]) => async () => {
        const revision = (
          await pool.query(
            "SELECT state->>'sourceSetRevision' AS revision FROM asset_source_state WHERE asset_id = $1",
            [id]
          )
        ).rows[0]?.revision;
        return assets.sources.accept(id, content, intent, revision ?? '0');
      };
    let first = '';
    let second = '';
    expect(
      await unchanged(async () => {
        first = await accept('first', add)();
      })
    ).toMatchObject({ revision: '1', capabilities: [{ kind: 'original-only', range: null }] });
    expect((await unchanged(() => assets.inspect())).capabilities).toContainEqual(
      expect.objectContaining({ kind: 'qualified', range: 'sdr' })
    );
    await unchanged(async () => {
      second = await accept('second', add)();
    });
    await unchanged(() => assets.inspect());
    await unchanged(() =>
      assets.sources.run((s) => s.selectDefault(sourceOwner, id, second, '2', announcementContext))
    );
    expect(await assets.lastContext(id)).toEqual(announcementContext);
    await unchanged(accept('third', { operation: 'replace-one', targetSourceId: second }));
    await unchanged(() =>
      assets.sources.run((s) => s.withdraw(sourceOwner, id, first, '4', announcementContext))
    );
    const before = await assets.read(id);
    expect(await announcedBy(id, () => assets.delete(id))).toEqual({
      assetId: id,
      revision: (BigInt(before?.revision ?? '0') + 1n).toString(),
      terminal: true,
      nativeCoverage: [],
      limits: [],
      capabilities: [],
    });
    expect(await assets.lastContext(id)).toEqual(announcementContext);
  });

  it('gives different content with equal categories its own revision', async () => {
    const id = await assets.create();
    const first = await assets.sources.accept(id, 'one', add, '0');
    const inspected = await announcedBy(id, () => assets.inspect());
    await assets.sources.accept(
      id,
      'two',
      { operation: 'replace-one', targetSourceId: first },
      '1'
    );
    const replaced = await announcedBy(id, () => assets.inspect());
    expect({ ...replaced, revision: '' }).toEqual({ ...inspected, revision: '' });
    expect(replaced.revision).not.toBe(inspected.revision);
  });

  it('ends an Asset that never had a Source', async () => {
    const id = await assets.create();
    expect(await announcedBy(id, () => assets.delete(id))).toMatchObject({
      revision: '1',
      terminal: true,
    });
  });

  it('lets nothing follow the terminal snapshot', async () => {
    const id = await assets.create();
    await assets.sources.accept(id, 'live', add, '0');
    const late = await assets.sources.prepare(id, 'late', add, '1');
    const work = (
      await assets.runtime.runPromise(InspectionStore.use((store) => store.claim(100)))
    ).find((item) => item.assetId === id);
    if (!work) throw new Error('Expected claimed inspection');
    await assets.delete(id, `delete-${id}`);
    const announced = await assets.announced(id);
    expect(announced.map(({ terminal }) => terminal)).toEqual([false, true]);
    await assets.runtime.runPromise(
      InspectionStore.use((store) =>
        store.completed(work, {
          kind: 'inspected',
          facts: { range: 'sdr', gamut: 'srgb', depth: null, alpha: 'opaque' },
        })
      )
    );
    await assets.runtime.runPromise(
      InspectionStore.use((store) => store.recover(work.sourceId, { invalidate: true }))
    );
    expect((await late.accept()).kind).not.toBe('candidate');
    await assets.delete(id, `delete-${id}`);
    await assets.delete(id);
    expect(await assets.announced(id)).toEqual(announced);
  });

  it('orders the terminal snapshot last when changes race the deletion', async () => {
    for (let round = 0; round < 5; round++) {
      const id = await assets.create();
      await assets.sources.accept(id, 'raced', add, '0');
      const late = await assets.sources.prepare(id, 'late', add, '1');
      await Promise.all([late.accept(), assets.inspect(), assets.delete(id)]);
      const announced = await assets.announced(id);
      expect(announced.map(({ terminal }) => terminal)).toEqual([
        ...announced.slice(1).map(() => false),
        true,
      ]);
      const revisions = announced.map(({ revision }) => Number(revision));
      expect(revisions).toEqual([...new Set(revisions)].sort((a, b) => a - b));
    }
  });

  it('stays silent when nothing an Asset can deliver changed', async () => {
    const id = await assets.create();
    await assets.sources.accept(id, 'silent', add, '0');
    const before = await assets.announced(id);
    await assets.sources.prepare(id, 'only-proposed', add, '1');
    await assets.read(id);
    await assets.inspect({ kind: 'uninspectable' });
    expect(await assets.announced(id)).toEqual(before);
  });

  it('announces nothing for a change that rolled back', async () => {
    const id = await assets.create();
    const store = await assets.runtime.runPromise(SourceStore);
    await expect(
      Effect.runPromise(
        store.transact(id, null, (state) => {
          if (!state) throw new Error('Expected Asset');
          state.deliveryRevision = '1';
          // Only an active Source can be the first Default, so this change cannot commit.
          return {
            state,
            result: null,
            analysisInput: {
              analysisInputId: `analysis_${id}`,
              sourceId: 'source_absent',
              purpose: 'wallpaper-colors',
              context: announcementContext,
            },
          };
        })
      )
    ).rejects.toThrow();
    expect(await assets.announced(id)).toEqual([]);
  });

  it('announces the limits of the configured processing support', async () => {
    const limited = await announcingAssets(pool, container.getConnectionUri(), {
      renditionLimits: { maxWidth: 1234 },
    });
    try {
      const id = await limited.create();
      await limited.sources.accept(id, 'limited', add, '0');
      await limited.inspect();
      const snapshot = (await limited.announced(id)).at(-1);
      expect(snapshot?.limits).toMatchObject([{ maxWidth: 1234 }]);
      expect(snapshot).toEqual(await limited.read(id));
    } finally {
      await limited.close();
    }
  });
});

it(
  'announces HDR outputs only where the process has the tools to deliver them',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-hdr-tools-'));
    const announceHdr = async (support: Parameters<typeof announcingAssets>[2]) => {
      const process = await announcingAssets(pool, container.getConnectionUri(), support);
      try {
        const id = await process.create();
        const store = await process.runtime.runPromise(SourceStore);
        await Effect.runPromise(
          store.transact(id, null, (state) => {
            if (!state) throw new Error('Expected Asset');
            state.sources.push({
              sourceId: `source_${id}`,
              layout: 'asset-layout-1',
              facts: {
                model: 'hdr-avif',
                mimeType: 'image/avif',
                width: 3840,
                height: 2160,
                byteLength: 10,
                digest: 'c'.repeat(64),
              },
            });
            state.defaultSourceId = `source_${id}`;
            state.sourceSetRevision = '1';
            state.deliveryRevision = '1';
            return { state, result: null };
          })
        );
        await process.inspect({
          kind: 'inspected',
          facts: {
            range: 'hdr',
            gamut: 'rec2020',
            depth: { kind: 'single', bits: 10 },
            alpha: 'opaque',
          },
        });
        const snapshot = (await process.announced(id)).at(-1);
        expect(snapshot).toEqual(await process.read(id));
        return snapshot?.capabilities;
      } finally {
        await process.close();
      }
    };
    try {
      await markQualifiedBuild(directory);
      const qualified = await announceHdr({ hdrToolchainDir: directory });
      expect(qualified).toHaveLength(5);
      expect(qualified).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'qualified', format: 'avif', range: 'hdr' }),
          expect.objectContaining({
            kind: 'qualified',
            format: 'avif',
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'single', bits: 12 },
          }),
          expect.objectContaining({
            kind: 'qualified',
            format: 'webp',
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'single', bits: 8 },
          }),
        ])
      );
      expect(await announceHdr({})).toMatchObject([{ kind: 'original-only', range: 'hdr' }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

describe('keeping announcements until they are published', drivenAdapterIntegrationTests, () => {
  const run = <A>(use: (outbox: AnnouncementOutboxPort) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(use(assets.outbox));
  const alerts = async (applicationIds = ['wallpaper']) =>
    (await run((outbox) => outbox.pendingAlerts(applicationIds, 1000))) ?? [];
  async function announceOne(applicationId = 'wallpaper') {
    const assetId = await assets.create();
    await pool.query('UPDATE owned_assets SET application_id = $2 WHERE id = $1', [
      assetId,
      applicationId,
    ]);
    await assets.sources.accept(assetId, 'stored', add, '0');
    const [announcement] = await assets.pending(assetId);
    if (!announcement) throw new Error('Expected a pending announcement');
    return { assetId, announcement };
  }

  it('offers the same announcement until its publication, which it dates for pruning', async () => {
    const { assetId, announcement } = await announceOne();
    expect(await assets.pending(assetId)).toEqual([announcement]);
    await pool.query(
      "UPDATE capability_announcements SET available_at = now() - interval '1 day' WHERE id = $1",
      [announcement.id]
    );
    await run((outbox) => outbox.published(announcement.id));
    const row = async () =>
      (
        await pool.query(
          "SELECT status, available_at, available_at > now() - interval '1 hour' AS dated FROM capability_announcements WHERE id = $1",
          [announcement.id]
        )
      ).rows[0];
    const published = await row();
    expect(published).toMatchObject({ status: 'published', dated: true });
    // A replica that published the same row late changes nothing.
    await run((outbox) => outbox.published(announcement.id));
    await run((outbox) => outbox.quarantine(announcement.id));
    expect(await row()).toEqual(published);
    expect(await assets.pending(assetId)).toEqual([]);
  });

  it('reports a quarantine once and offers it unchanged after recovery', async () => {
    const { assetId, announcement } = await announceOne();
    await run((outbox) => outbox.quarantine(announcement.id));
    expect(await assets.pending(assetId)).toEqual([]);
    const alert = (await alerts()).find(({ id }) => id === announcement.id);
    if (!alert) throw new Error('Expected an alert');
    expect(alert).toMatchObject({ assetId, applicationId: 'wallpaper' });
    await run((outbox) => outbox.alerted(alert));
    expect((await alerts()).some(({ id }) => id === announcement.id)).toBe(false);
    expect(await run((outbox) => outbox.recover(announcement.id))).toBe(true);
    expect(await run((outbox) => outbox.recover(announcement.id))).toBe(false);
    expect(await run((outbox) => outbox.recover(`capabilities_${randomUUID()}`))).toBe(false);
    expect(await assets.pending(assetId)).toEqual([announcement]);
    await run((outbox) => outbox.quarantine(announcement.id));
    // A notice sent before the recovery does not hide the new failure.
    await run((outbox) => outbox.alerted(alert));
    const again = (await alerts()).find(({ id }) => id === announcement.id);
    expect(again?.notificationId).not.toBe(alert.notificationId);
  });

  it('offers an Asset’s announcements strictly in order, without holding back others', async () => {
    const { assetId, announcement: first } = await announceOne();
    await assets.delete(assetId);
    const other = await announceOne();
    expect(await assets.pending(assetId)).toEqual([first]);
    expect(await assets.pending(other.assetId)).toEqual([other.announcement]);
    await run((outbox) => outbox.published(first.id));
    expect(await assets.pending(assetId)).toMatchObject([{ snapshot: { terminal: true } }]);
  });

  it('never offers a quarantined announcement again once a newer one replaced it', async () => {
    const { assetId, announcement: replaced } = await announceOne();
    await run((outbox) => outbox.quarantine(replaced.id));
    await assets.delete(assetId);
    const [terminal] = await assets.pending(assetId);
    if (!terminal) throw new Error('Expected the terminal announcement');
    expect(terminal.snapshot.terminal).toBe(true);
    await run((outbox) => outbox.published(terminal.id));
    expect(await run((outbox) => outbox.recover(replaced.id))).toBe(false);
    // Pruning removes published announcements, which must not reopen the ended Asset.
    await pool.query('DELETE FROM capability_announcements WHERE id = $1', [terminal.id]);
    expect(await run((outbox) => outbox.recover(replaced.id))).toBe(false);
    expect(await assets.pending(assetId)).toEqual([]);
  });

  it('recovers a quarantined terminal announcement', async () => {
    const assetId = await assets.create();
    await assets.delete(assetId);
    const [terminal] = await assets.pending(assetId);
    if (!terminal) throw new Error('Expected the terminal announcement');
    await run((outbox) => outbox.quarantine(terminal.id));
    expect(await run((outbox) => outbox.recover(terminal.id))).toBe(true);
    expect(await assets.pending(assetId)).toEqual([terminal]);
  });

  it('reports the quarantines of configured applications first', async () => {
    const unroutable = await announceOne('retired');
    const routable = await announceOne();
    for (const { announcement } of [unroutable, routable])
      await run((outbox) => outbox.quarantine(announcement.id));
    const applications = (await alerts()).map(({ applicationId }) => applicationId);
    expect(applications.at(-1)).toBe('retired');
    expect(applications.lastIndexOf('wallpaper')).toBeLessThan(applications.indexOf('retired'));
  });

  it('announces deletions that happened before announcements existed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-announcements-'));
    const name = `upgrade_${randomUUID().replaceAll('-', '')}`;
    await pool.query(`CREATE DATABASE ${name}`);
    const uri = new URL(container.getConnectionUri());
    uri.pathname = `/${name}`;
    const { pool: upgrade, close } = openPool(uri.toString());
    try {
      await cp('./drizzle', directory, { recursive: true });
      const path = join(directory, 'meta/_journal.json');
      const journal: { entries: { tag: string }[] } = JSON.parse(await readFile(path, 'utf8'));
      const added = journal.entries.findIndex(({ tag }) =>
        tag.endsWith('capability-announcements')
      );
      expect(added).toBeGreaterThan(0);
      await writeFile(
        path,
        JSON.stringify({ ...journal, entries: journal.entries.slice(0, added) })
      );
      await migrateAsset(upgrade, directory);
      await upgrade.query(
        `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject, deleted_at)
         VALUES ('asset_gone', 'wallpaper', 'wallpaper', 'clerk', 'owner', now()),
                ('asset_live', 'wallpaper', 'wallpaper', 'clerk', 'owner', NULL)`
      );
      await upgrade.query(
        `INSERT INTO asset_deletions (asset_id, deleted_at, source_set_revision, delivery_revision, evidence_expires_at)
         VALUES ('asset_gone', now(), '3', '7', now())`
      );
      await migrateAsset(upgrade);
      const { rows } = await upgrade.query(
        'SELECT application_id, status, snapshot FROM capability_announcements'
      );
      expect(rows).toEqual([
        {
          application_id: 'wallpaper',
          status: 'pending',
          snapshot: {
            assetId: 'asset_gone',
            revision: '7',
            terminal: true,
            nativeCoverage: [],
            limits: [],
            capabilities: [],
          },
        },
      ]);
    } finally {
      await close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
