import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inspectionPostgresLayer } from '../src/adapters/inspection/index.js';
import { sourcePostgresLayer } from '../src/adapters/sources/index.js';
import {
  InspectionStore,
  type InspectionWork,
  type SupplementaryFacts,
} from '../src/capabilities/inspection/index.js';
import { type SourceFacts, SourceStore } from '../src/capabilities/sources/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let runtime: ManagedRuntime.ManagedRuntime<InspectionStore | SourceStore, unknown>;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  const options = {
    databaseUrl: container.getConnectionUri(),
    maxAttempts: 2,
    retryDelayMs: 1,
    leaseMs: 60000,
  };
  runtime = ManagedRuntime.make(
    Layer.merge(inspectionPostgresLayer(options), sourcePostgresLayer(options))
  );
});
afterAll(async () => {
  await runtime?.dispose();
  await pool?.end();
  await container?.stop();
});

const facts = (width: number, height: number): SourceFacts => ({
  model: 'sdr-jpeg',
  mimeType: 'image/jpeg',
  width,
  height,
  byteLength: 10,
  digest: 'b'.repeat(64),
  hasAlpha: false,
  orientation: 1,
});
const complete: SupplementaryFacts = {
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 8 },
  alpha: 'opaque',
};
const run = <A, E>(effect: Effect.Effect<A, E, InspectionStore | SourceStore>) =>
  runtime.runPromise(effect);
const inspection = <A, E>(f: (port: InspectionStore['Service']) => Effect.Effect<A, E>) =>
  run(
    Effect.gen(function* () {
      return yield* f(yield* InspectionStore);
    })
  );
async function createAsset(assetId: string) {
  await pool.query(
    `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject)
     VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'owner')`,
    [assetId]
  );
}
/** Accepts Sources through the production Source store, as candidate acceptance does. */
const accept = (assetId: string, ...sources: { sourceId: string; facts: SourceFacts }[]) =>
  run(
    Effect.gen(function* () {
      const port = yield* SourceStore;
      return yield* port.transact(assetId, null, (state) => {
        if (!state) throw new Error('Missing Asset');
        for (const source of sources) state.sources.push({ ...source, layout: 'asset-layout-1' });
        state.defaultSourceId ??= sources[0]?.sourceId ?? null;
        state.sourceSetRevision = (BigInt(state.sourceSetRevision) + 1n).toString();
        state.deliveryRevision = (BigInt(state.deliveryRevision) + 1n).toString();
        return { state, result: state.deliveryRevision };
      });
    })
  );
const withdraw = (assetId: string, sourceId: string) =>
  run(
    Effect.gen(function* () {
      const port = yield* SourceStore;
      return yield* port.transact(assetId, null, (state) => {
        if (!state) throw new Error('Missing Asset');
        state.sources = state.sources.filter((source) => source.sourceId !== sourceId);
        state.sourceSetRevision = (BigInt(state.sourceSetRevision) + 1n).toString();
        state.deliveryRevision = (BigInt(state.deliveryRevision) + 1n).toString();
        return {
          state,
          result: null,
          retirement: { sourceId, evidenceExpiresAt: new Date(Date.now() + 60000).toISOString() },
        };
      });
    })
  );
const pendingAlerts = async () =>
  (await inspection((port) => port.pendingAlerts(['wallpaper']))).alerts;
/** Claims once the retry backoff has elapsed. */
async function claimWhenDue(sourceId: string) {
  let work: InspectionWork | undefined;
  await expect
    .poll(
      async () => {
        work = (await inspection((port) => port.claim(100))).find(
          (item) => item.sourceId === sourceId
        );
        return work !== undefined;
      },
      { timeout: 5000 }
    )
    .toBe(true);
  if (!work) throw new Error(`Expected claim for ${sourceId}`);
  return work;
}
async function claimFor(sourceId: string) {
  const claimed = await inspection((port) => port.claim(100));
  const work = claimed.find((item) => item.sourceId === sourceId);
  if (!work) throw new Error(`Expected claim for ${sourceId}`);
  return work;
}

describe('durable supplementary inspection persistence', drivenAdapterIntegrationTests, () => {
  it('starts with a revision 0 empty Asset and records pending inspection atomically with first acceptance', async () => {
    await createAsset('asset_first');
    expect(await inspection((port) => port.describe('asset_first'))).toEqual({
      assetId: 'asset_first',
      deliveryRevision: '0',
      defaultSourceId: null,
      sources: [],
    });
    expect(await accept('asset_first', { sourceId: 'source_first', facts: facts(400, 300) })).toBe(
      '1'
    );
    const described = await inspection((port) => port.describe('asset_first'));
    expect(described).toMatchObject({
      deliveryRevision: '1',
      defaultSourceId: 'source_first',
      sources: [
        {
          sourceId: 'source_first',
          facts: facts(400, 300),
          inspection: { status: 'pending', facts: null },
        },
      ],
    });
    expect(await inspection((port) => port.describe('asset_unknown'))).toBeNull();
  });

  it('persists facts under current membership, advances the delivery revision and ignores stale leases', async () => {
    await createAsset('asset_inspected');
    await accept('asset_inspected', { sourceId: 'source_inspected', facts: facts(400, 300) });
    const work = await claimFor('source_inspected');
    expect(work).toMatchObject({ assetId: 'asset_inspected', attempts: 1, facts: facts(400, 300) });
    const pending = await inspection((port) => port.describe('asset_inspected'));
    expect(pending?.sources[0]?.inspection.retryAt).toBeGreaterThan(Date.now());
    await inspection((port) =>
      port.completed({ ...work, leaseId: 'stale' }, { kind: 'inspected', facts: complete })
    );
    expect((await inspection((port) => port.describe('asset_inspected')))?.deliveryRevision).toBe(
      '1'
    );
    await inspection((port) => port.completed(work, { kind: 'inspected', facts: complete }));
    expect(await inspection((port) => port.describe('asset_inspected'))).toMatchObject({
      deliveryRevision: '2',
      sources: [{ inspection: { status: 'inspected', facts: complete } }],
    });
    // A replayed completion for the finished lease cannot change state again.
    await inspection((port) => port.completed(work, { kind: 'uninspectable' }));
    expect(await inspection((port) => port.describe('asset_inspected'))).toMatchObject({
      deliveryRevision: '2',
      sources: [{ inspection: { status: 'inspected' } }],
    });
  });

  it('records terminal uninspectable Sources without changing the revision', async () => {
    await createAsset('asset_terminal');
    await accept('asset_terminal', { sourceId: 'source_terminal', facts: facts(40, 30) });
    const work = await claimFor('source_terminal');
    await inspection((port) => port.completed(work, { kind: 'uninspectable' }));
    expect(await inspection((port) => port.describe('asset_terminal'))).toMatchObject({
      deliveryRevision: '1',
      sources: [{ inspection: { status: 'uninspectable', facts: null } }],
    });
  });

  it('discards late results for withdrawn Sources and never claims them again', async () => {
    await createAsset('asset_withdrawn');
    await accept(
      'asset_withdrawn',
      { sourceId: 'source_kept', facts: facts(400, 300) },
      { sourceId: 'source_withdrawn', facts: facts(800, 600) }
    );
    const work = await claimFor('source_withdrawn');
    await withdraw('asset_withdrawn', 'source_withdrawn');
    await inspection((port) => port.completed(work, { kind: 'inspected', facts: complete }));
    const described = await inspection((port) => port.describe('asset_withdrawn'));
    expect(described?.sources.map((source) => source.sourceId)).toEqual(['source_kept']);
    expect(described?.deliveryRevision).toBe('2');
    const { rows } = await pool.query(
      `SELECT status, facts FROM source_inspections WHERE source_id = 'source_withdrawn'`
    );
    expect(rows).toEqual([{ status: 'obsolete', facts: null }]);
    expect(await inspection((port) => port.recover('source_withdrawn'))).toBe(false);
  });

  it('skips pending work for deleted Assets and hides them from byte-free reads', async () => {
    await createAsset('asset_deleted');
    await accept('asset_deleted', { sourceId: 'source_deleted', facts: facts(400, 300) });
    await pool.query(`UPDATE owned_assets SET deleted_at = now() WHERE id = 'asset_deleted'`);
    const claimed = await inspection((port) => port.claim(100));
    expect(claimed.some((work) => work.sourceId === 'source_deleted')).toBe(false);
    expect(await inspection((port) => port.describe('asset_deleted'))).toBeNull();
    const { rows } = await pool.query(
      `SELECT status FROM source_inspections WHERE source_id = 'source_deleted'`
    );
    expect(rows).toEqual([{ status: 'obsolete' }]);
  });

  it('retires obsolete work without delaying live inspection behind it', async () => {
    await createAsset('asset_gone_first');
    await accept('asset_gone_first', { sourceId: 'source_gone_first', facts: facts(400, 300) });
    await createAsset('asset_live_next');
    await accept('asset_live_next', { sourceId: 'source_live_next', facts: facts(400, 300) });
    await pool.query(
      `UPDATE source_inspections SET available_at = now() - interval '1 hour'
       WHERE source_id = 'source_gone_first'`
    );
    await pool.query(`UPDATE owned_assets SET deleted_at = now() WHERE id = 'asset_gone_first'`);
    const claimed = await inspection((port) => port.claim(1));
    // The oldest ready row is obsolete; the claim still returns live work after it.
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.sourceId).not.toBe('source_gone_first');
    const { rows } = await pool.query(
      `SELECT status FROM source_inspections WHERE source_id = 'source_gone_first'`
    );
    expect(rows).toEqual([{ status: 'obsolete' }]);
  });

  it('bounds stale-row retirement per claim while still claiming live work behind a large backlog', async () => {
    await createAsset('asset_live_behind_backlog');
    await accept('asset_live_behind_backlog', {
      sourceId: 'source_live_behind_backlog',
      facts: facts(400, 300),
    });
    await pool.query(
      `UPDATE source_inspections SET available_at = now() - interval '90 minutes'
       WHERE source_id = 'source_live_behind_backlog'`
    );
    await pool.query(
      `INSERT INTO source_inspections (source_id, asset_id, application_id, status, attempts, available_at)
       SELECT 'source_stale_backlog_' || n, 'asset_stale_backlog', 'wallpaper', 'pending', 0, now() - interval '2 hours'
       FROM generate_series(1, 150) AS n`
    );
    const claimed = await inspection((port) => port.claim(1));
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.sourceId).toBe('source_live_behind_backlog');
    const backlogStatus = async () =>
      (
        await pool.query(
          `SELECT status, count(*)::int AS count FROM source_inspections
           WHERE asset_id = 'asset_stale_backlog' GROUP BY status ORDER BY status`
        )
      ).rows;
    expect(await backlogStatus()).toEqual([
      { status: 'obsolete', count: 100 },
      { status: 'pending', count: 50 },
    ]);
    await inspection((port) => port.claim(1));
    expect(await backlogStatus()).toEqual([{ status: 'obsolete', count: 150 }]);
  });

  it('never quarantines or alerts for Sources withdrawn during their final attempt', async () => {
    await createAsset('asset_final');
    await accept(
      'asset_final',
      { sourceId: 'source_final_kept', facts: facts(400, 300) },
      { sourceId: 'source_final_withdrawn', facts: facts(800, 600) }
    );
    const first = await claimFor('source_final_withdrawn');
    await inspection((port) => port.failed(first));
    const second = await claimWhenDue('source_final_withdrawn');
    await withdraw('asset_final', 'source_final_withdrawn');
    await inspection((port) => port.failed(second));
    const { rows } = await pool.query(
      `SELECT status FROM source_inspections WHERE source_id = 'source_final_withdrawn'`
    );
    expect(rows).toEqual([{ status: 'obsolete' }]);
    expect(
      (await pendingAlerts()).some((alert) => alert.sourceId === 'source_final_withdrawn')
    ).toBe(false);
  });

  it('drops alerts for Sources withdrawn after quarantine', async () => {
    await createAsset('asset_late');
    await accept(
      'asset_late',
      { sourceId: 'source_late_kept', facts: facts(400, 300) },
      { sourceId: 'source_late_withdrawn', facts: facts(800, 600) }
    );
    const first = await claimFor('source_late_withdrawn');
    await inspection((port) => port.failed(first));
    const second = await claimWhenDue('source_late_withdrawn');
    await inspection((port) => port.failed(second));
    expect((await pendingAlerts()).map((alert) => alert.sourceId)).toContain(
      'source_late_withdrawn'
    );
    await withdraw('asset_late', 'source_late_withdrawn');
    expect((await pendingAlerts()).map((alert) => alert.sourceId)).not.toContain(
      'source_late_withdrawn'
    );
    const { rows } = await pool.query(
      `SELECT status FROM source_inspections WHERE source_id = 'source_late_withdrawn'`
    );
    expect(rows).toEqual([{ status: 'obsolete' }]);
  });

  it('drops alerts for Sources whose Asset is deleted after quarantine', async () => {
    await createAsset('asset_deleted_late');
    await accept('asset_deleted_late', {
      sourceId: 'source_deleted_late',
      facts: facts(800, 600),
    });
    const first = await claimFor('source_deleted_late');
    await inspection((port) => port.failed(first));
    const second = await claimWhenDue('source_deleted_late');
    await inspection((port) => port.failed(second));
    expect((await pendingAlerts()).map((alert) => alert.sourceId)).toContain('source_deleted_late');
    await pool.query(`UPDATE owned_assets SET deleted_at = now() WHERE id = 'asset_deleted_late'`);
    expect((await pendingAlerts()).map((alert) => alert.sourceId)).not.toContain(
      'source_deleted_late'
    );
    const { rows } = await pool.query(
      `SELECT status FROM source_inspections WHERE source_id = 'source_deleted_late'`
    );
    expect(rows).toEqual([{ status: 'obsolete' }]);
  });

  it('never lets unroutable quarantines hold back routable alerts', async () => {
    await createAsset('asset_routable');
    await accept('asset_routable', { sourceId: 'source_routable', facts: facts(400, 300) });
    const first = await claimFor('source_routable');
    await inspection((port) => port.failed(first));
    const second = await claimWhenDue('source_routable');
    await inspection((port) => port.failed(second));
    // One active Source whose application is no longer configured...
    await createAsset('asset_unroutable');
    await accept('asset_unroutable', { sourceId: 'source_unroutable', facts: facts(400, 300) });
    await pool.query(
      `UPDATE source_inspections SET application_id = 'retired', status = 'quarantined',
         attempts = 2, available_at = now() - interval '1 day'
       WHERE source_id = 'source_unroutable'`
    );
    // ...and more withdrawn unroutable quarantines than one batch, all older than routable work.
    await pool.query(
      `INSERT INTO source_inspections (source_id, asset_id, application_id, status, attempts, available_at)
       SELECT 'source_retired_' || n, 'asset_retired', 'retired', 'quarantined', 2, now() - interval '1 day'
       FROM generate_series(1, 150) AS n`
    );
    const result = await inspection((port) => port.pendingAlerts(['wallpaper']));
    expect(result.unroutable).toBe(1);
    expect(result.alerts.map((alert) => alert.sourceId)).toContain('source_routable');
    expect(result.alerts.every((alert) => alert.applicationId === 'wallpaper')).toBe(true);
    const { rows } = await pool.query(
      `SELECT status, count(*)::int AS count FROM source_inspections
       WHERE application_id = 'retired' GROUP BY status ORDER BY status`
    );
    expect(rows).toEqual([
      { status: 'obsolete', count: 150 },
      { status: 'quarantined', count: 1 },
    ]);
    // Another replica holding the row does not hide it from the count.
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(
        `SELECT 1 FROM source_inspections WHERE source_id = 'source_unroutable' FOR UPDATE`
      );
      expect((await inspection((port) => port.pendingAlerts(['wallpaper']))).unroutable).toBe(1);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
    // Withdrawing the last unroutable Source clears the condition entirely.
    await withdraw('asset_unroutable', 'source_unroutable');
    expect((await inspection((port) => port.pendingAlerts(['wallpaper']))).unroutable).toBe(0);
  });

  it('quarantines an expired final lease only while its Source is still active', async () => {
    const expiring = ManagedRuntime.make(
      inspectionPostgresLayer({
        databaseUrl: container.getConnectionUri(),
        maxAttempts: 1,
        retryDelayMs: 1,
        leaseMs: 1,
      })
    );
    try {
      const store = <A, E>(f: (port: InspectionStore['Service']) => Effect.Effect<A, E>) =>
        expiring.runPromise(
          Effect.gen(function* () {
            return yield* f(yield* InspectionStore);
          })
        );
      await createAsset('asset_expiring');
      await accept(
        'asset_expiring',
        { sourceId: 'source_expiring_kept', facts: facts(400, 300) },
        { sourceId: 'source_expiring_withdrawn', facts: facts(800, 600) }
      );
      const claimed = await store((port) => port.claim(100));
      expect(claimed.map((work) => work.sourceId)).toEqual(
        expect.arrayContaining(['source_expiring_kept', 'source_expiring_withdrawn'])
      );
      await withdraw('asset_expiring', 'source_expiring_withdrawn');
      const status = async (sourceId: string) =>
        (await pool.query(`SELECT status FROM source_inspections WHERE source_id = $1`, [sourceId]))
          .rows[0]?.status;
      await expect
        .poll(
          async () => {
            await store((port) => port.claim(100));
            return [
              await status('source_expiring_kept'),
              await status('source_expiring_withdrawn'),
            ];
          },
          { timeout: 5000 }
        )
        .toEqual(['quarantined', 'obsolete']);
    } finally {
      await expiring.dispose();
    }
  });

  it('retries technical failures, quarantines exhausted inspection once and supports deliberate recovery', async () => {
    await createAsset('asset_failing');
    await accept('asset_failing', { sourceId: 'source_failing', facts: facts(400, 300) });
    const first = await claimFor('source_failing');
    await inspection((port) => port.failed(first));
    const second = await claimWhenDue('source_failing');
    expect(second.attempts).toBe(2);
    await inspection((port) => port.failed(second));
    expect(await inspection((port) => port.describe('asset_failing'))).toMatchObject({
      sources: [{ inspection: { status: 'failed', facts: null } }],
    });
    const alerts = await pendingAlerts();
    const alert = alerts.find((item) => item.sourceId === 'source_failing');
    expect(alert).toMatchObject({ assetId: 'asset_failing', applicationId: 'wallpaper' });
    if (!alert) throw new Error('Expected alert');
    await inspection((port) => port.alerted(alert));
    expect((await pendingAlerts()).some((item) => item.sourceId === 'source_failing')).toBe(false);
    expect(await inspection((port) => port.recover('source_failing'))).toBe(true);
    expect(await inspection((port) => port.recover('source_failing'))).toBe(false);
    const recovered = await claimFor('source_failing');
    expect(recovered.attempts).toBe(1);
    await inspection((port) => port.completed(recovered, { kind: 'inspected', facts: complete }));
    expect(await inspection((port) => port.describe('asset_failing'))).toMatchObject({
      sources: [{ inspection: { status: 'inspected', facts: complete } }],
    });
  });

  it('keeps usable facts through reinspection until explicitly invalidated', async () => {
    await createAsset('asset_reinspected');
    await accept('asset_reinspected', { sourceId: 'source_reinspected', facts: facts(400, 300) });
    await inspection((port) =>
      Effect.flatMap(port.claim(100), (claimed) => {
        const work = claimed.find((item) => item.sourceId === 'source_reinspected');
        if (!work) throw new Error('Expected claim');
        return port.completed(work, { kind: 'inspected', facts: complete });
      })
    );
    expect(await inspection((port) => port.recover('source_reinspected'))).toBe(true);
    expect(await inspection((port) => port.describe('asset_reinspected'))).toMatchObject({
      deliveryRevision: '2',
      sources: [{ inspection: { status: 'pending', facts: complete } }],
    });
    const work = await claimFor('source_reinspected');
    await inspection((port) => port.failed(work));
    const retry = await claimWhenDue('source_reinspected');
    await inspection((port) => port.failed(retry));
    expect(await inspection((port) => port.describe('asset_reinspected'))).toMatchObject({
      deliveryRevision: '2',
      sources: [{ inspection: { status: 'failed', facts: complete } }],
    });
    expect(
      await inspection((port) => port.recover('source_reinspected', { invalidate: true }))
    ).toBe(true);
    expect(await inspection((port) => port.describe('asset_reinspected'))).toMatchObject({
      deliveryRevision: '3',
      sources: [{ inspection: { status: 'pending', facts: null } }],
    });
  });
});

it(
  'starts pending inspection for Sources that were already active before the upgrade',
  drivenAdapterIntegrationTests,
  async () => {
    await pool.query('CREATE DATABASE inspection_upgrade');
    const url = new URL(container.getConnectionUri());
    url.pathname = '/inspection_upgrade';
    const upgrade = new Pool({ connectionString: url.toString() });
    const directory = await mkdtemp(join(tmpdir(), 'inspection-upgrade-'));
    try {
      await cp('./drizzle', directory, { recursive: true });
      const journalPath = join(directory, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(journalPath, 'utf8'));
      // The pre-upgrade database stops before 0021; later migrations follow it in the upgrade.
      journal.entries = journal.entries.filter(
        (entry: { tag: string }) => entry.tag < '0021_inspect-existing-sources'
      );
      await writeFile(journalPath, JSON.stringify(journal));
      await migrate(drizzle(upgrade), { migrationsFolder: directory });
      await upgrade.query(`INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject)
      VALUES ('asset_live', 'wallpaper', 'wallpaper', 'clerk', 'owner'),
             ('asset_gone', 'wallpaper', 'wallpaper', 'clerk', 'owner')`);
      await upgrade.query(`UPDATE owned_assets SET deleted_at = now() WHERE id = 'asset_gone'`);
      for (const [assetId, sourceId] of [
        ['asset_live', 'source_live'],
        ['asset_gone', 'source_gone'],
      ])
        await upgrade.query(`INSERT INTO asset_source_state (asset_id, state) VALUES ($1, $2)`, [
          assetId,
          JSON.stringify({
            sources: [{ sourceId, facts: facts(10, 10), layout: 'asset-layout-1' }],
          }),
        ]);
      await migrate(drizzle(upgrade), { migrationsFolder: './drizzle' });
      const { rows } = await upgrade.query(
        'SELECT source_id, asset_id, application_id, status, attempts, facts FROM source_inspections'
      );
      expect(rows).toEqual([
        {
          source_id: 'source_live',
          asset_id: 'asset_live',
          application_id: 'wallpaper',
          status: 'pending',
          attempts: 0,
          facts: null,
        },
      ]);
    } finally {
      await upgrade.end();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
