import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Effect, Layer, ManagedRuntime } from 'effect';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { Database, databaseLayer } from '../../src/adapters/database/index.js';
import { erasureResultsLayer, erasuresLayer } from '../../src/adapters/erasure/index.js';
import { eventStoreLayer } from '../../src/adapters/events/index.js';
import { attachmentPostgresLayer } from '../../src/adapters/picture-attachments/store.js';
import { pictureImportStoreLayer } from '../../src/adapters/picture-imports/index.js';
import { profileStoreLayer } from '../../src/adapters/profiles/index.js';
import {
  type ErasureCommand,
  ErasureCommands,
  ErasureLedger,
  ErasureResults,
  Erasures,
  IdentityDeletion,
  type LedgerEntry,
} from '../../src/capabilities/erasure/index.js';
import type { MaintenanceStore } from '../../src/capabilities/maintenance/index.js';
import {
  type AttachmentDelivery,
  PictureAttachments,
  pictureAttachmentsLayer,
} from '../../src/capabilities/picture-attachments/index.js';
import type { PictureImportStore } from '../../src/capabilities/picture-imports/index.js';
import { ProfileStore } from '../../src/capabilities/profile/index.js';
import { rowsContaining } from './database.js';
import { erasureOnlyLayer } from './erasures.js';
import { profilePolicy } from './profiles.js';

type Services =
  | Database
  | Erasures
  | ErasureResults
  | ProfileStore
  | MaintenanceStore
  | PictureAttachments
  | PictureImportStore
  | AttachmentDelivery;

/** Every User store on one migrated database, which each test starts with empty. */
export function erasureDatabase() {
  let container: StartedPostgreSqlContainer;
  let sql: ReturnType<typeof postgres>;
  let runtime: ManagedRuntime.ManagedRuntime<Services, unknown>;
  let databaseUrl: string;
  const wiredRuntimes: Array<ManagedRuntime.ManagedRuntime<Erasures | ErasureResults, unknown>> =
    [];
  const run = <A>(effect: Effect.Effect<A, unknown, Services>) => runtime.runPromise(effect);
  const now = new Date();

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    databaseUrl = container.getConnectionUri().replace('localhost', '127.0.0.1');
    sql = postgres(databaseUrl);
    await migrate(drizzle(sql), { migrationsFolder: './drizzle' });
    const attachments = attachmentPostgresLayer({
      maxAttempts: 3,
      retryDelayMs: 1,
      leaseMs: 1000,
    });
    runtime = ManagedRuntime.make(
      Layer.mergeAll(
        erasureOnlyLayer,
        erasureResultsLayer,
        profileStoreLayer(profilePolicy),
        eventStoreLayer(),
        pictureImportStoreLayer,
        pictureAttachmentsLayer.pipe(Layer.provideMerge(attachments))
      ).pipe(Layer.provideMerge(databaseLayer({ databaseUrl })))
    );
  });
  beforeEach(async () => {
    await sql`truncate profiles, handle_claims, outbox_events, wallpaper_ownership, profile_erasures, erasure_receipts, picture_attachment_quarantine cascade`;
  });
  afterEach(async () => {
    while (wiredRuntimes.length) await wiredRuntimes.pop()?.dispose();
  });
  afterAll(async () => {
    await runtime?.dispose();
    await sql?.end();
    await container?.stop();
  });

  const create = (profileId: string, handle: string, imageUrl: string | null = null) =>
    run(
      ProfileStore.use((store) =>
        store.create({ profileId, handle, displayName: 'Ada', imageUrl, now })
      )
    );
  const erase = (profileId = 'owner') =>
    run(Erasures.use((erasures) => erasures.identityDeleted(profileId)));
  const attachments = <A>(use: (service: PictureAttachments) => Effect.Effect<A, unknown>) =>
    run(PictureAttachments.use(use));

  const rowsMentioning = (value: string) => rowsContaining(sql, value);

  async function wiredErasures(
    eraseIdentity: IdentityDeletion['delete'] = () => Effect.void,
    deliver: ErasureCommands['send'] = () => Effect.void,
    record: ErasureLedger['record'] = () => Effect.void
  ) {
    const db = await runtime.runPromise(Database);
    const deletions: string[] = [];
    const sent: ErasureCommand[] = [];
    const ledger: LedgerEntry[] = [];
    const wired = ManagedRuntime.make(
      Layer.merge(erasuresLayer, erasureResultsLayer).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Database, db),
            Layer.succeed(ErasureCommands, {
              send: (command) =>
                Effect.suspend(() => {
                  sent.push(command);
                  return deliver(command);
                }),
            }),
            Layer.succeed(ErasureLedger, {
              record: (entry) =>
                Effect.suspend(() => {
                  ledger.push(entry);
                  return record(entry);
                }),
            }),
            Layer.succeed(IdentityDeletion, {
              delete: (profileId) =>
                Effect.suspend(() => {
                  deletions.push(profileId);
                  return eraseIdentity(profileId);
                }),
            })
          )
        )
      )
    );
    wiredRuntimes.push(wired);
    const exec = <A, E>(use: (service: Erasures) => Effect.Effect<A, E>) =>
      wired.runPromise(Erasures.use(use));
    const results = <A, E>(use: (service: ErasureResults) => Effect.Effect<A, E>) =>
      wired.runPromise(ErasureResults.use(use));
    const recordDue = (isStopping?: () => boolean) => exec((e) => e.recordDue(isStopping));
    return {
      deletions,
      sent,
      ledger,
      run: exec,
      results,
      runtime: wired,
      recordDue,
      isErased: (profileId: string) => run(ProfileStore.use((store) => store.isErased(profileId))),
      dispatch: async (isStopping?: () => boolean) => {
        await recordDue();
        return exec((e) => e.sendDue(isStopping));
      },
      deleteIdentities: async (isStopping?: () => boolean) => {
        await recordDue();
        return exec((e) => e.deleteIdentities(isStopping));
      },
      confirm: ({ id: commandId, target }: ErasureCommand, deletedWallpapers = 0) =>
        results((r) =>
          r.confirmed(
            target === 'wallpapers'
              ? { commandId, target, deletedWallpapers }
              : { commandId, target }
          )
        ),
      refused: (commandId: string) => results((r) => r.refused(commandId)),
      request: async (profileId = 'owner') => {
        const outcome = await exec((e) => e.request({ profileId }));
        if (outcome._tag !== 'Accepted') throw new Error(outcome.reason);
        return outcome.receiptToken;
      },
      receipt: (token: string) => exec((e) => e.receipt(token)),
    };
  }

  return {
    now,
    run,
    create,
    erase,
    attachments,
    rowsMentioning,
    wiredErasures,
    sql: () => sql,
    runtime: () => runtime,
    databaseUrl: () => databaseUrl,
  };
}
