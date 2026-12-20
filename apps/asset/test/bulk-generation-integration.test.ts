import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bulkGenerationPostgresLayer } from '../src/adapters/bulk-generation/index.js';
import { activateLifecycle } from '../src/adapters/lifecycle/index.js';
import { parseAuthority } from '../src/authority.js';
import {
  BulkGeneration,
  BulkGenerationStore,
  type FileFailure,
  makeBulkGenerationLayer,
  type PopulationAsset,
} from '../src/capabilities/bulk-generation/index.js';
import { bulkGenerationControlContract } from './contracts/bulk-generation-controls.js';
import { bulkGenerationRunContract } from './contracts/bulk-generation-runs.js';
import {
  type BulkGenerationStoreHarness,
  bulkGenerationStoreContract,
} from './contracts/bulk-generation-store.js';
import { authorityFixture } from './fixtures/authority.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const revision = 'a'.repeat(64);
let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await pool.query(
    'INSERT INTO asset_configuration (id, revision, materialization_revision) VALUES (1, $1, $2)',
    ['configuration', revision]
  );
}, 60000);
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

async function addAsset(
  assetType: string,
  outcomes: PopulationAsset['outcomes'] = [],
  applicationId = 'wallpaper'
) {
  const assetId = `asset_${randomUUID()}`;
  await pool.query(
    `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject) VALUES ($1, $3, $2, 'clerk', 'owner')`,
    [assetId, assetType, applicationId]
  );
  for (const outcome of outcomes)
    await pool.query(
      'INSERT INTO materialization_outcomes (asset_id, target, revision, kind) VALUES ($1, $2, $3, $4)',
      [assetId, outcome.target, outcome.revision, outcome.kind]
    );
  return assetId;
}
/** Per-Asset generation scheduled again, as a Source change does. */
async function reschedule(assetId: string) {
  await pool.query(
    "UPDATE materialization_jobs SET generation = generation + 1, status = 'pending' WHERE asset_id = $1",
    [assetId]
  );
}
/** Per-Asset generation finishes its latest schedule, settling failed targets when given. */
async function finishGeneration(assetId: string, failure?: FileFailure) {
  await pool.query('UPDATE materialization_jobs SET status = $2 WHERE asset_id = $1', [
    assetId,
    failure ? 'quarantined' : 'completed',
  ]);
  if (failure?.kind === 'targets')
    for (const { target, reason } of failure.targets)
      await pool.query(
        "INSERT INTO materialization_outcomes (asset_id, target, revision, kind, reason) VALUES ($1, $2, $3, 'failed', $4)",
        [assetId, target, revision, reason]
      );
}
const store = () =>
  bulkGenerationPostgresLayer({ databaseUrl: container.getConnectionUri(), leaseMs: 30000 });

const storeHarness = async (): Promise<BulkGenerationStoreHarness> => {
  const runtime = ManagedRuntime.make(store());
  return {
    port: await runtime.runPromise(BulkGenerationStore),
    revision,
    activate: (next, targets = {}) =>
      Effect.runPromise(
        activateLifecycle(container.getConnectionUri(), {
          identity: `configuration-${next}`,
          materialization: {
            revision: next,
            supportRevision: 'support',
            targets: Object.fromEntries(
              Object.entries(targets).map(([type, identities]) => [
                type,
                identities.map((identity) => ({ identity })),
              ])
            ),
          },
        })
      ),
    addAsset,
    deleteAsset: async (assetId) => {
      await pool.query('UPDATE owned_assets SET deleted_at = now() WHERE id = $1', [assetId]);
    },
    expireLease: async (planId) => {
      await pool.query(
        "UPDATE bulk_generation_plans SET available_at = now() - interval '1 second' WHERE id = $1",
        [planId]
      );
    },
    expireRunLease: async (runId) => {
      await pool.query(
        "UPDATE bulk_generation_runs SET available_at = now() - interval '1 second' WHERE id = $1",
        [runId]
      );
    },
    reschedule,
    finishGeneration,
    quarantine: async (assetId) => {
      await pool.query(
        "INSERT INTO materialization_jobs (asset_id, application_id, status) VALUES ($1, 'wallpaper', 'quarantined')",
        [assetId]
      );
    },
    close: () => runtime.dispose(),
  };
};
bulkGenerationStoreContract(drivenAdapterIntegrationTests, storeHarness);
bulkGenerationRunContract(drivenAdapterIntegrationTests, storeHarness);
bulkGenerationControlContract(drivenAdapterIntegrationTests, storeHarness);

it(
  'plans a population over several database pages and shows its summaries',
  drivenAdapterIntegrationTests,
  async () => {
    const configuration = { ...parseAuthority(authorityFixture()).materialization, revision };
    const [target] = configuration.targets.picture ?? [];
    if (!target) throw new Error('Expected a configured picture target');
    await addAsset('picture', [{ target: target.identity, revision, kind: 'materialized' }]);
    for (let index = 0; index < 4; index++) await addAsset('picture');
    const runtime = ManagedRuntime.make(
      makeBulkGenerationLayer(configuration, { populationPage: 2, pagesPerAdvance: 1 }).pipe(
        Layer.provide(store())
      )
    );
    try {
      const all = await runtime.runPromise(
        BulkGeneration.use((bulk) =>
          bulk.plan({
            idempotencyKey: randomUUID(),
            scope: { kind: 'asset-types', assetTypes: ['picture'] },
          })
        )
      );
      if (all.kind !== 'created') throw new Error('Expected a plan');
      for (let index = 0; index < 100; index++)
        if (!(await runtime.runPromise(BulkGeneration.use((bulk) => bulk.advance()))).progressed)
          break;
      const inspected = await runtime.runPromise(
        BulkGeneration.use((bulk) => bulk.inspect(all.plan.planId, { limit: 100 }))
      );
      const configured = configuration.targets.picture?.length ?? 0;
      expect(inspected).toMatchObject({ readiness: 'ready', plan: { assets: 5 } });
      if (inspected.kind !== 'plan') throw new Error('Expected the plan');
      expect(inspected.summaries).toHaveLength(configured);
      expect(inspected.summaries.find((item) => item.target === target.identity)).toMatchObject({
        applicable: 5,
        unchanged: 1,
        new: 4,
      });
      expect(
        inspected.summaries
          .filter((item) => item.target !== target.identity)
          .every((item) => item.applicable === 5 && item.new === 5)
      ).toBe(true);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'keeps an Asset whose creation commits during plan creation inside the high-water mark',
  drivenAdapterIntegrationTests,
  async () => {
    const assetType = `type_${randomUUID().slice(0, 8)}`;
    const creating = await pool.connect();
    const runtime = ManagedRuntime.make(store());
    try {
      await creating.query('BEGIN');
      const [inserted] = (
        await creating.query<{ id: string; position: string }>(
          `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject) VALUES ($1, 'wallpaper', $2, 'clerk', 'owner') RETURNING id, position`,
          [`asset_${randomUUID()}`, assetType]
        )
      ).rows;
      if (!inserted) throw new Error('Expected the Asset row');
      const port = await runtime.runPromise(BulkGenerationStore);
      const created = runtime.runPromise(
        port.create({
          planId: `plan_${randomUUID()}`,
          idempotencyKey: randomUUID(),
          request: 'in-flight',
          revision,
          scope: { kind: 'asset-types', assetTypes: [assetType] },
          summaries: [],
        })
      );
      // The plan must wait for the in-flight creation instead of drawing its mark around it.
      const deadline = Date.now() + 10000;
      while (
        (
          await pool.query(
            "SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'owned_assets'::regclass"
          )
        ).rowCount === 0
      ) {
        if (Date.now() > deadline) throw new Error('Plan creation did not wait for the Asset');
        await new Promise((resolve) => setImmediate(resolve));
      }
      await creating.query('COMMIT');
      const outcome = await created;
      if (outcome.kind !== 'created') throw new Error('Expected a plan');
      expect(outcome.plan.highWaterMark).toBeGreaterThanOrEqual(Number(inserted.position));
    } finally {
      await creating.query('ROLLBACK').catch(() => undefined);
      creating.release();
      await runtime.dispose();
    }
  }
);
