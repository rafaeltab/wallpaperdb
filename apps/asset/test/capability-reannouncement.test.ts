import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { InspectionStore } from '../src/capabilities/inspection/index.js';
import { SourceStore } from '../src/capabilities/sources/index.js';
import { markQualifiedBuild } from './fixtures/hdr-tools.js';
import { type Population, populations } from './fixtures/reannouncement.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let databases: Awaited<ReturnType<typeof populations>>;
beforeAll(async () => {
  databases = await populations();
}, 60000);
afterAll(async () => {
  await databases?.stop();
});

type Process = Awaited<ReturnType<Population['start']>>;
const add = { operation: 'add' } as const;
const narrow = { renditionLimits: { maxWidth: 1111 } };
const narrower = { renditionLimits: { maxWidth: 999 } };
const widths = (snapshots: Awaited<ReturnType<Process['announced']>>) =>
  snapshots.map(({ limits, terminal }) => (terminal ? 'ended' : (limits[0]?.maxWidth ?? null)));
const inspectedAssets = async (process: Process, count: number) => {
  const ids: string[] = [];
  for (let index = 0; index < count; index++) ids.push(await process.createInspected());
  return ids;
};

describe('after a restart with other limits', drivenAdapterIntegrationTests, () => {
  it('announces every affected Asset once, at a newer revision and equal to the read', () =>
    databases.use(async ({ start }) => {
      const before = await start();
      const ids = await inspectedAssets(before, 3);
      const announced = await Promise.all(ids.map((id) => before.announced(id)));

      const after = await start(narrow);
      await after.finish();
      for (const [index, id] of ids.entries()) {
        const snapshots = await after.announced(id);
        const prior = announced[index] ?? [];
        expect(snapshots.slice(0, -1)).toEqual(prior);
        const latest = snapshots.at(-1);
        expect(latest).toMatchObject({ terminal: false, limits: [{ maxWidth: 1111 }] });
        expect(latest).toEqual(await after.read(id));
        expect(BigInt(latest?.revision ?? 0)).toBeGreaterThan(BigInt(prior.at(-1)?.revision ?? 0));
      }
    }));

  it('stays silent about Assets whose capabilities the change does not touch', () =>
    databases.use(async ({ start }) => {
      const before = await start();
      const deleted = await before.createInspected();
      await before.delete(deleted);
      const uninspected = await before.create();
      await before.sources.accept(uninspected, 'original-only', add, '0');
      const empty = await before.create();
      const proposed = await before.create();
      await before.sources.prepare(proposed, 'never accepted', add, '0');
      const ids = [uninspected, empty, proposed, deleted];
      const announced = await Promise.all(ids.map((id) => before.announced(id)));
      const read = await before.read(uninspected);

      const after = await start(narrow);
      await after.finish();
      expect(await Promise.all(ids.map((id) => after.announced(id)))).toEqual(announced);
      expect(await after.read(uninspected)).toEqual(read);
      expect(await after.read(proposed)).toMatchObject({ revision: '0' });
    }));

  it('reads and delivers by the new limits before any Asset is announced again', () =>
    databases.use(async ({ start }) => {
      const before = await start();
      const id = await before.createInspected();
      const after = await start(narrow);
      expect(await after.read(id)).toMatchObject({ limits: [{ maxWidth: 1111 }] });
      expect(await before.delivers(id, 1400)).toBe('rendition');
      expect(await after.delivers(id, 1400)).toBe('unsupported');
      expect(await after.delivers(id, 1000)).toBe('rendition');
      expect(widths(await after.announced(id)).at(-1)).not.toBe(1111);
    }));

  it('plans and generates nothing', () =>
    databases.use(async ({ start, pool }) => {
      const before = await start();
      await inspectedAssets(before, 2);
      const work = async () =>
        Promise.all(
          ['bulk_generation_plans', 'bulk_generation_runs', 'materialization_jobs'].map(
            async (table) => (await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows
          )
        );
      const existing = await work();
      const after = await start(narrow);
      await after.finish();
      expect(await work()).toEqual(existing);
    }));
});

describe('after a restart without a relevant change', drivenAdapterIntegrationTests, () => {
  it('announces nothing and has no Asset to compare', () =>
    databases.use(async ({ start, activate }) => {
      const before = await start();
      const id = await before.createInspected();
      await before.finish();
      const announced = await before.announced(id);

      const same = await start();
      expect(await same.advance()).toBe(0);
      // The processing deadline is no capability, and neither is another configuration as such.
      await activate('revision-2');
      const other = await start(
        { renditionLimits: { timeoutMs: 1000 } },
        { configuration: 'revision-2' }
      );
      expect(await other.advance()).toBe(0);
      expect(await other.announced(id)).toEqual(announced);
    }));
});

it(
  'compares every Asset after a build that may decide otherwise, and announces only differences',
  drivenAdapterIntegrationTests,
  () =>
    databases.use(async ({ start }) => {
      const before = await start({ capabilityCode: 'code-1' });
      const id = await before.createInspected();
      const announced = await before.announced(id);
      const after = await start({ capabilityCode: 'code-2' });
      expect(await after.advance()).toBe(1);
      expect(await after.advance()).toBe(0);
      expect(await after.announced(id)).toEqual(announced);
    })
);

describe('Assets from before announcements existed', drivenAdapterIntegrationTests, () => {
  it('announces each of them once', () =>
    databases.use(async ({ start, pool }) => {
      const process = await start();
      const ids = await inspectedAssets(process, 2);
      const revision = (await process.read(ids[0] ?? ''))?.revision;
      await pool.query('DELETE FROM capability_announcements');
      await pool.query(
        'UPDATE asset_source_state SET announced_support = DEFAULT, announced_content = DEFAULT'
      );
      const upgraded = await start();
      await upgraded.finish();
      for (const id of ids) {
        expect(await upgraded.announced(id)).toEqual([await upgraded.read(id)]);
        expect(Number((await upgraded.read(id))?.revision)).toBeGreaterThan(Number(revision));
      }
      expect(await (await start()).advance()).toBe(0);
    }));
});

describe('while existing Assets are announced again', drivenAdapterIntegrationTests, () => {
  it('continues after an interruption without repeating finished Assets', () =>
    databases.use(async ({ start }) => {
      const before = await start();
      const ids = await inspectedAssets(before, 5);
      const announcedAgain = async (process: Process) =>
        Promise.all(
          ids.map(
            async (id) =>
              widths(await process.announced(id)).filter((width) => width === 1111).length
          )
        );
      const interrupted = await start(narrow);
      expect(await interrupted.advance(2)).toBe(2);
      expect(await interrupted.finished()).toBe(false);
      const finished = await announcedAgain(interrupted);
      expect(finished.reduce((sum, count) => sum + count, 0)).toBe(2);

      const resumed = await start(narrow);
      expect(await resumed.advance(2)).toBe(2);
      expect(await resumed.advance(2)).toBe(1);
      expect(await resumed.finished()).toBe(true);
      expect(await resumed.advance(2)).toBe(0);
      expect(await announcedAgain(resumed)).toEqual([1, 1, 1, 1, 1]);
    }));

  it('ends on the latest limits when they change again halfway', () =>
    databases.use(async ({ start }) => {
      const before = await start();
      const ids = await inspectedAssets(before, 4);
      const first = await start(narrow);
      expect(await first.advance(2)).toBe(2);
      const second = await start(narrower);
      expect(await first.advance()).toBe(0);
      await second.finish();
      expect([await first.finished(), await second.finished()]).toEqual([false, true]);
      const announced = await Promise.all(
        ids.map(async (id) => widths(await second.announced(id)))
      );
      expect(announced.map((snapshots) => snapshots.at(-1))).toEqual([999, 999, 999, 999]);
      expect(announced.filter((snapshots) => snapshots.includes(1111))).toHaveLength(2);
    }));

  it('ends where it began when the change is taken back halfway', () =>
    databases.use(async ({ start }) => {
      const before = await start();
      const ids = await inspectedAssets(before, 2);
      const original = widths(await before.announced(ids[0] ?? '')).at(-1);
      const narrowed = await start(narrow);
      expect(await narrowed.advance(1)).toBe(1);
      const restored = await start();
      await restored.finish();
      const announced = await Promise.all(
        ids.map(async (id) => widths(await restored.announced(id)).slice(2))
      );
      // The Asset the narrowed limits never reached has nothing new to announce.
      expect([...announced].sort((a, b) => a.length - b.length)).toEqual([[], [1111, original]]);
    }));

  it('leaves an Asset to the Source change or deletion that came first', () =>
    databases.use(async ({ start }) => {
      const before = await start();
      const [changed = '', deleted = ''] = await inspectedAssets(before, 2);
      const after = await start(narrow);
      await after.sources.accept(changed, 'second', add, '1');
      await after.delete(deleted);
      const announced = await after.announced(changed);
      expect(widths(announced).at(-1)).toBe(1111);
      await after.finish();
      expect(await after.announced(changed)).toEqual(announced);
      expect(widths(await after.announced(deleted)).at(-1)).toBe('ended');
      expect(widths(await after.announced(deleted))).not.toContain(1111);
    }));

  it('orders its snapshots with changes and deletions that race it', () =>
    databases.use(async ({ start }) => {
      const before = await start();
      const ids = await inspectedAssets(before, 6);
      const after = await start(narrow);
      const other = await start(narrow);
      await Promise.all([
        after.finish(),
        other.finish(),
        ...ids.map((id, index) =>
          index % 2
            ? after.delete(id)
            : after.sources.accept(id, `raced ${id}`, add, '1').then(() => after.inspect())
        ),
      ]);
      await after.finish();
      for (const [index, id] of ids.entries()) {
        const announced = await after.announced(id);
        const revisions = announced.map(({ revision }) => Number(revision));
        expect(revisions).toEqual([...new Set(revisions)].sort((a, b) => a - b));
        expect(widths(announced).at(-1)).toBe(index % 2 ? 'ended' : 1111);
        if (index % 2 === 0) expect(announced.at(-1)).toEqual(await after.read(id));
      }
    }));

  it('waits while many announcements are unpublished, so new changes are not held up', () =>
    databases.use(async ({ start, pool }) => {
      const before = await start();
      const ids = await inspectedAssets(before, 5);
      const publishAll = () =>
        pool.query("UPDATE capability_announcements SET status = 'published'");
      await publishAll();
      const after = await start(narrow, { maxPending: 3 });
      expect(await after.advance(2)).toBe(2);
      expect(await after.advance(2)).toBe(2);
      expect(await after.advance(2)).toBe(0);
      await publishAll();
      expect(await after.advance(2)).toBe(1);
      for (const id of ids) expect(widths(await after.announced(id)).at(-1)).toBe(1111);
    }));

  it('does not wait for an Asset that is changing', () =>
    databases.use(async ({ start, pool }) => {
      const before = await start();
      const [busy = '', idle = ''] = await inspectedAssets(before, 2);
      const after = await start(narrow);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM owned_assets WHERE id = $1 FOR UPDATE', [busy]);
        expect(await after.advance()).toBe(1);
        expect(widths(await after.announced(idle)).at(-1)).toBe(1111);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
      await after.finish();
      expect(widths(await after.announced(busy)).at(-1)).toBe(1111);
    }));
});

it('survives losing its database connection and continues', drivenAdapterIntegrationTests, () =>
  databases.use(async ({ start, pool }) => {
    const before = await start();
    const id = await before.createInspected();
    const after = await start(narrow);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE asset_configuration SET revision = revision');
      const outcome = after.advance().then(
        () => 'advanced',
        () => 'failed'
      );
      await vi.waitFor(async () => {
        const { rowCount } = await client.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        expect(rowCount).toBe(1);
      });
      expect(await outcome).toBe('failed');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await after.finish();
    expect(widths(await after.announced(id)).at(-1)).toBe(1111);
  })
);

describe('a process with outdated support', drivenAdapterIntegrationTests, () => {
  it('leaves the announcement of its changes to the current support', () =>
    databases.use(async ({ start }) => {
      const outdated = await start();
      const current = await start(narrow);
      const id = await outdated.create();
      await outdated.sources.accept(id, 'one', add, '0');
      await outdated.inspect();
      expect(await outdated.announced(id)).toEqual([]);
      expect(await outdated.advance()).toBe(0);
      await current.finish();
      const announced = await current.announced(id);
      expect(widths(announced)).toEqual([1111]);
      expect(announced).toEqual([await current.read(id)]);
      await outdated.delete(id);
      expect(widths(await outdated.announced(id))).toEqual([1111, 'ended']);
    }));

  it('leaves a change behind that looks like the last announcement', () =>
    databases.use(async ({ start }) => {
      const outdated = await start();
      const current = await start(narrow);
      const id = await current.create();
      const first = await current.sources.accept(id, 'one', add, '0');
      await current.inspect();
      const replace = { operation: 'replace-one', targetSourceId: first } as const;
      await outdated.sources.accept(id, 'two', replace, '1');
      await outdated.inspect();
      const before = await current.announced(id);
      await current.finish();
      const after = await current.announced(id);
      expect(after).toHaveLength(before.length + 1);
      expect(after.at(-1)).toEqual(await current.read(id));
    }));

  it('announces nothing once another configuration is activated', () =>
    databases.use(async ({ start, activate }) => {
      const outdated = await start({}, { leaseMs: 1 });
      const id = await outdated.createInspected();
      const announced = await outdated.announced(id);
      await activate('revision-2');
      await outdated.runtime.runPromise(
        InspectionStore.use((store) =>
          store
            .describe(id)
            .pipe(
              Effect.flatMap((asset) =>
                store.recover(asset?.sources[0]?.sourceId ?? '', { invalidate: true })
              )
            )
        )
      );
      expect(await outdated.advance()).toBe(0);
      expect(await outdated.announced(id)).toEqual(announced);
      await expect(start()).rejects.toThrow();

      const current = await start(narrow, { configuration: 'revision-2' });
      await current.finish();
      expect(await current.announced(id)).toEqual([...announced, await current.read(id)]);
    }));

  it('gives way again when it restarted beside the current support and then stopped', () =>
    databases.use(async ({ start, pool }) => {
      const current = await start(narrow);
      const id = await current.createInspected();
      const restarted = await start();
      await restarted.finish();
      expect(widths(await restarted.announced(id)).at(-1)).not.toBe(1111);
      expect(await current.advance()).toBe(0);

      await pool.query("UPDATE capability_support SET renewed_at = now() - interval '1 hour'");
      await current.finish();
      expect(widths(await current.announced(id)).at(-1)).toBe(1111);
      expect(await restarted.advance()).toBe(0);
    }));

  it('stays outdated while the current support is renewed', () =>
    databases.use(async ({ start, pool }) => {
      const outdated = await start();
      const current = await start(narrow);
      await pool.query("UPDATE capability_support SET renewed_at = now() - interval '50 seconds'");
      await current.advance();
      await pool.query(
        "UPDATE capability_support SET renewed_at = renewed_at - interval '50 seconds'"
      );
      const id = await outdated.createInspected();
      expect(await outdated.advance()).toBe(0);
      expect(await outdated.announced(id)).toEqual([]);
    }));
});

it(
  'withdraws HDR outputs from existing Assets when the tools are gone, and offers them again',
  drivenAdapterIntegrationTests,
  () =>
    databases.use(async ({ start }) => {
      const directory = await mkdtemp(join(tmpdir(), 'asset-hdr-tools-'));
      try {
        await markQualifiedBuild(directory);
        const equipped = await start({ hdrToolchainDir: directory });
        const id = await equipped.create();
        const store = await equipped.runtime.runPromise(SourceStore);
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
        await equipped.inspect({
          kind: 'inspected',
          facts: {
            range: 'hdr',
            gamut: 'rec2020',
            depth: { kind: 'single', bits: 10 },
            alpha: 'opaque',
          },
        });
        const sdr = await equipped.createInspected();
        const kinds = async () =>
          (await equipped.announced(id)).map(({ capabilities }) => capabilities[0]?.kind);
        expect(await kinds()).toEqual(['original-only', 'qualified']);
        const announcedSdr = await equipped.announced(sdr);
        await (await start()).finish();
        expect(await kinds()).toEqual(['original-only', 'qualified', 'original-only']);
        await (await start({ hdrToolchainDir: directory })).finish();
        expect((await kinds()).slice(2)).toEqual(['original-only', 'qualified']);
        // SDR Assets deliver the same with and without the tools.
        expect(await equipped.announced(sdr)).toEqual(announcedSdr);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    })
);
