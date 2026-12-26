import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOperator } from '../scripts/operator.js';
import { lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import { reconciliationPostgresLayer } from '../src/adapters/reconciliation/index.js';
import { sourcePostgresLayer } from '../src/adapters/sources/index.js';
import { type Acceptance, LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import { ReconciliationStore } from '../src/capabilities/reconciliation/index.js';
import { activateAs, authorityFixture } from './fixtures/authority.js';
import { setSources } from './fixtures/owned-sources.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { serviceCompositionTests } from './helpers/tags.js';

const day = 86_400_000;
const bucket = 'restored-assets';
const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const layout = 'asset-layout-1';
const sourceKey = (asset: string, source: string) =>
  `${layout}/assets/${asset}/sources/${source}/original`;
const renditionKey = (asset: string, digit: string) =>
  `${layout}/assets/${asset}/materialized/${digit.repeat(64)}/output`;
const uploadKey = (id: string) => `${layout}/private/candidates/${id}/input`;
const cropKey = (id: string) => `${layout}/private/candidates/${id}/canonical`;

/** PostgreSQL and SeaweedFS are real, and each is restored to a moment of its own. */
describe('Asset after a restore', { ...serviceCompositionTests, timeout: 60_000 }, () => {
  const tester = new Tester().withS3().withS3Bucket(bucket);
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;
  let directory: string;
  let report: string;
  let commands = 0;
  const makeStores = (databaseUrl: string) => {
    const options = { databaseUrl, maxAttempts: 3, retryDelayMs: 1, leaseMs: 1000 };
    return ManagedRuntime.make(
      Layer.mergeAll(
        lifecyclePostgresLayer({ ...options, revision: 'revision-1' }),
        sourcePostgresLayer(options),
        reconciliationPostgresLayer({ databaseUrl })
      )
    );
  };
  let stores: ReturnType<typeof makeStores>;

  beforeAll(async () => {
    [container, directory] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').start(),
      mkdtemp(join(tmpdir(), 'asset-restore-')),
      tester.setup(),
    ]);
    ({ pool, close: closePool } = openPool(container.getConnectionUri()));
    await migrateAsset(pool);
    await activateAs(container, 'revision-1');
    stores = makeStores(container.getConnectionUri());
    report = join(directory, 'report.json');
    const authority = join(directory, 'authority.json');
    await writeFile(authority, JSON.stringify(authorityFixture()));
    const s3 = tester.getS3();
    for (const [name, value] of Object.entries({
      DATABASE_URL: container.getConnectionUri(),
      ASSET_AUTHORITY_FILE: authority,
      S3_ENDPOINT: s3.endpoints.fromHost,
      S3_ACCESS_KEY_ID: s3.options.accessKey,
      S3_SECRET_ACCESS_KEY: s3.options.secretKey,
      S3_BUCKET: bucket,
    }))
      vi.stubEnv(name, value);
  }, 90_000);
  beforeEach(() => {
    process.exitCode = undefined;
  });
  afterAll(async () => {
    process.exitCode = undefined;
    vi.unstubAllEnvs();
    await stores?.dispose();
    await closePool?.();
    await Promise.all([
      container?.stop(),
      tester.destroy(),
      rm(directory, { recursive: true, force: true }),
    ]);
  });

  const accept = (applicationId: string, decision: Acceptance['decision'], subject?: string) => {
    const commandId = `command-${++commands}`;
    return stores.runPromise(
      LifecycleStore.use((store) =>
        store.accept({
          revision: 'revision-1',
          applicationId,
          canonical: commandId,
          ...(subject ? { ownerSubject: subject } : {}),
          correlation: { commandId, applicationReference: 'reference' },
          decision,
          context: { occurrence: { source: 'https://test/restore', id: commandId } },
        })
      )
    );
  };
  const create = async (subject: string, sources: readonly string[]) => {
    const created = await accept(
      'wallpaper',
      { kind: 'create', assetType: 'wallpaper', owner: { namespace: 'clerk', subject } },
      subject
    );
    if (created.outcome !== 'created') throw new Error('Expected Asset');
    await stores.runPromise(setSources(created.assetId, sources));
    for (const source of sources) await store(sourceKey(created.assetId, source));
    return created.assetId;
  };
  const remove = (assetId: string) =>
    accept('wallpaper', {
      kind: 'delete',
      assetId,
      evidenceRetentionMsByType: { wallpaper: 7 * day },
    });
  const erase = (subject: string) =>
    accept(
      'user',
      {
        kind: 'erase-owner',
        owner: { namespace: 'clerk', subject },
        fencedUntil: new Date(Date.now() + 14 * day),
      },
      subject
    );
  const store = (key: string) =>
    tester.s3
      .getS3Client()
      .send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: new Uint8Array([1, 2, 3]) }));
  /** The files among these that still have bytes. */
  const withBytes = async (keys: readonly string[]) => {
    const present: string[] = [];
    for (const key of keys) {
      const head = await tester.s3
        .getS3Client()
        .send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      if (head.ContentLength) present.push(key);
      else expect(head.Metadata).toEqual({ reclaimed: 'true' });
    }
    return present;
  };
  const reconcile = () => runOperator(['reconcile', '--report', report]);
  const purge = () => runOperator(['purge-unowned', '--report', report]);
  const readReport = async () => JSON.parse(await readFile(report, 'utf8'));

  it('reclaims the files that an older bucket brings back, and never those of a live Asset', async () => {
    const live = await create('user_live', ['live-replaced']);
    await stores.runPromise(setSources(live, ['live-current']));
    await store(sourceKey(live, 'live-current'));
    const deleted = await create('user_gone', ['gone-source']);
    await erase('user_gone');
    const retained = await create('user_live', ['retained-source']);
    await remove(retained);
    const gone = [sourceKey(live, 'live-replaced'), sourceKey(deleted, 'gone-source')];
    const kept = [sourceKey(live, 'live-current'), sourceKey(retained, 'retained-source')];
    expect(await reconcile()).toMatchObject({ _tag: 'Reconciled', reclaimed: 0, waiting: 1 });
    expect(await withBytes([...gone, ...kept])).toEqual(kept);

    // The bucket goes back to before the deletions, while the database stays.
    const lost = [renditionKey(deleted, 'a'), sourceKey(deleted, 'unknown-to-database')];
    const unrecorded = [renditionKey(live, 'b'), sourceKey(live, 'newer-than-database')];
    for (const key of [...gone, ...lost, ...unrecorded]) await store(key);
    expect(await reconcile()).toEqual({
      _tag: 'Reconciled',
      reclaimed: 4,
      waiting: 1,
      unowned: 0,
      unrecorded: 2,
    });
    expect(await withBytes([...gone, ...lost])).toEqual([]);
    expect(await withBytes([...kept, ...unrecorded])).toEqual([...kept, ...unrecorded]);
    expect((await readReport()).unrecorded.sort()).toEqual([...unrecorded].sort());
    expect(await reconcile()).toMatchObject({ reclaimed: 0, waiting: 1, unrecorded: 2 });
  });

  it('goes on where a crash stopped it', async () => {
    const assetId = await create('user_crash', ['crash-one', 'crash-two']);
    await erase('user_crash');
    await reconcile();
    const keys = ['crash-one', 'crash-two'].map((source) => sourceKey(assetId, source));
    for (const key of keys) await store(key);
    // The crash comes after the first file's cleanup became due again, before anything was fenced.
    expect(
      await stores.runPromise(
        ReconciliationStore.use((service) =>
          service.settle([{ kind: 'source', assetId, sourceId: 'crash-one' }])
        )
      )
    ).toEqual(['queued']);
    expect(await withBytes(keys)).toEqual(keys);
    expect(await reconcile()).toMatchObject({ _tag: 'Reconciled', reclaimed: 1 });
    expect(await withBytes(keys)).toEqual([]);
  });

  it('leaves files without an Asset until an operator purges the reported ones', async () => {
    const reported = [
      sourceKey('asset_newer_than_database', 'source'),
      renditionKey('asset_newer_than_database', 'c'),
      uploadKey('upload_newer_than_database'),
      cropKey('crop_newer_than_database'),
    ];
    for (const key of reported) await store(key);
    expect(await reconcile()).toMatchObject({ _tag: 'Reconciled', unowned: 4 });
    expect((await readReport()).unowned.sort()).toEqual([...reported].sort());
    expect(await withBytes(reported)).toEqual(reported);

    const appeared = sourceKey('asset_after_report', 'source');
    await store(appeared);
    // This Asset exists again by the time of the purge.
    const known = await create('user_live', []);
    await pool.query('UPDATE owned_assets SET id = $1 WHERE id = $2', [
      'asset_newer_than_database',
      known,
    ]);
    expect(await purge()).toEqual({ purged: 2, skipped: 2 });
    expect(await withBytes([...reported, appeared])).toEqual([...reported.slice(0, 2), appeared]);
  });

  it('names the measured Assets that are deleted or unknown, and refuses a cut-off list', async () => {
    const live = await create('user_measured', []);
    const deleted = await create('user_measured', []);
    await remove(deleted);
    const measured = join(directory, 'measured.json');
    const ended = () => runOperator(['ended-assets', '--measured', measured]);
    const list = JSON.stringify({ measured: [live, deleted, 'asset_never_created'] });
    await writeFile(measured, list);
    expect(await ended()).toEqual({
      owner: 'asset',
      ended: [deleted, 'asset_never_created'],
    });
    await writeFile(measured, JSON.stringify({ measured: [] }));
    expect(await ended()).toEqual({ owner: 'asset', ended: [] });
    for (const broken of ['', '{}', list.slice(0, -5)]) {
      await writeFile(measured, broken);
      await expect(ended()).rejects.toThrow();
    }
  });

  it('fails while cleanup is quarantined', async () => {
    const assetId = await create('user_stuck', ['stuck-source']);
    await erase('user_stuck');
    await pool.query("UPDATE source_cleanup SET status = 'quarantined' WHERE asset_id = $1", [
      assetId,
    ]);
    expect(await reconcile()).toEqual({ _tag: 'Unfinished', due: 0, quarantined: 1 });
    expect(process.exitCode).toBe(1);
    await runOperator(['recover-cleanup', '--id', 'source:stuck-source']);
    expect(await reconcile()).toMatchObject({ _tag: 'Reconciled' });
    expect(await withBytes([sourceKey(assetId, 'stuck-source')])).toEqual([]);
  });

  it('keeps an upload in progress and a rendition of a current Source', async () => {
    const assetId = await create('user_upload', ['rendered-source']);
    const upload = uploadKey('upload_in_progress');
    const rendition = renditionKey(assetId, 'd');
    await store(upload);
    await store(rendition);
    await pool.query(
      `INSERT INTO source_candidates
        (asset_id, candidate_id, idempotency_key, source_id, expires_at, terminal, candidate)
        VALUES ($1, 'upload_in_progress', 'key', 'next-source', now() + interval '1 day', false, '{}')`,
      [assetId]
    );
    await pool.query(
      `INSERT INTO materialization_writes (asset_id, materialized_id, source_id)
        VALUES ($1, $2, 'rendered-source')`,
      [assetId, 'd'.repeat(64)]
    );
    const outcomes = await stores.runPromise(
      ReconciliationStore.use((service) =>
        service.settle([
          { kind: 'candidate', candidateId: 'upload_in_progress' },
          { kind: 'materialized', assetId, materializedId: 'd'.repeat(64) },
        ])
      ).pipe(Effect.orDie)
    );
    expect(outcomes).toEqual(['in-use', 'in-use']);
  });
});
