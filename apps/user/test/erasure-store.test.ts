import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { type Effect, Layer, ManagedRuntime } from 'effect';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import { erasureStoreLayer } from '../src/adapters/erasure/index.js';
import { eventStoreLayer } from '../src/adapters/events/index.js';
import { attachmentPostgresLayer } from '../src/adapters/picture-attachments/store.js';
import { pictureImportStoreLayer } from '../src/adapters/picture-imports/index.js';
import { profileStoreLayer } from '../src/adapters/profiles/index.js';
import { ErasureStore } from '../src/capabilities/erasure/index.js';
import { MaintenanceStore } from '../src/capabilities/maintenance/index.js';
import {
  AttachmentDelivery,
  type PictureAttachment,
  PictureAttachments,
  pictureAttachmentsLayer,
} from '../src/capabilities/picture-attachments/index.js';
import { PictureImportStore } from '../src/capabilities/picture-imports/index.js';
import { ProfileStore } from '../src/capabilities/profile/index.js';
import { erasureStoreContract } from './contracts/erasure-store.js';
import { profilePolicy } from './helpers/profiles.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

type Services =
  | ErasureStore
  | ProfileStore
  | MaintenanceStore
  | PictureAttachments
  | PictureImportStore
  | AttachmentDelivery;

describe('PostgreSQL erasure', drivenAdapterIntegrationTests, () => {
  let container: StartedPostgreSqlContainer;
  let sql: ReturnType<typeof postgres>;
  let runtime: ManagedRuntime.ManagedRuntime<Services, unknown>;
  const run = <A>(effect: Effect.Effect<A, unknown, Services>) => runtime.runPromise(effect);
  const now = new Date();

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const databaseUrl = container.getConnectionUri().replace('localhost', '127.0.0.1');
    sql = postgres(databaseUrl);
    await migrate(drizzle(sql), { migrationsFolder: './drizzle' });
    const attachments = attachmentPostgresLayer({
      maxAttempts: 3,
      retryDelayMs: 1,
      leaseMs: 1000,
    });
    runtime = ManagedRuntime.make(
      Layer.mergeAll(
        erasureStoreLayer,
        profileStoreLayer(profilePolicy),
        eventStoreLayer(),
        pictureImportStoreLayer,
        pictureAttachmentsLayer.pipe(Layer.provideMerge(attachments))
      ).pipe(Layer.provide(databaseLayer({ databaseUrl })))
    );
  });
  beforeEach(async () => {
    await sql`truncate profiles, handle_claims, outbox_events, wallpaper_ownership, profile_erasures, picture_attachment_quarantine cascade`;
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
    run(ErasureStore.use((store) => store.begin(profileId, now)));
  const attachments = <A>(use: (service: PictureAttachments) => Effect.Effect<A, unknown>) =>
    run(PictureAttachments.use(use));
  const claimPublications = () => run(AttachmentDelivery.use((delivery) => delivery.claim()));

  /** Every row of every table, so that a table added later is searched too. */
  async function rowsMentioning(value: string) {
    const tables = await sql<{ name: string }[]>`
      select table_name as name from information_schema.tables where table_schema = 'public'`;
    const found: Record<string, number> = {};
    for (const { name } of tables) {
      const [row] = await sql<{ count: number }[]>`
        select count(*)::int as count from ${sql(name)} t where t::text like ${`%${value}%`}`;
      if (row?.count) found[name] = row.count;
    }
    return found;
  }

  describe('shared ErasureStore contract', () => {
    erasureStoreContract(async () => ({
      store: await runtime.runPromise(ErasureStore),
      isErased: (profileId) => run(ProfileStore.use((store) => store.isErased(profileId))),
    }));
  });

  it('leaves the Profile ID only in the fence and the deletion announcement', async () => {
    await create('owner', 'lina', 'https://img.clerk.com/private');
    await create('other', 'grace');
    for (const handle of ['lina-two', 'lina-three'])
      await run(
        ProfileStore.use((store) =>
          store.transact({ profileId: 'owner', now, handle }, () => ({
            _tag: 'Change',
            mutation: { type: 'handle', handle, scheduledAliases: [] },
          }))
        )
      );
    for (const [wallpaperId, profileId] of [
      ['wp_owner', 'owner'],
      ['wp_other', 'other'],
    ] as const)
      await run(
        MaintenanceStore.use((store) => store.recordWallpaperOwnership({ wallpaperId, profileId }))
      );
    await attachments((service) => service.begin({ profileId: 'owner' }, 'first', 3));

    await erase();

    expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1, outbox_events: 1 });
    expect(await rowsMentioning('lina')).toEqual({});
    expect(await rowsMentioning('img.clerk.com')).toEqual({});
    expect(
      await sql`select subject, published_at, payload->'profile' as profile from outbox_events where aggregate_id = 'owner'`
    ).toEqual([
      { subject: 'profile.deleted', published_at: null, profile: { id: 'owner', version: 4 } },
    ]);
    expect(await run(ProfileStore.use((store) => store.read('other', now)))).toMatchObject({
      handle: 'grace',
      version: 1,
    });
    expect(await sql`select wallpaper_id from wallpaper_ownership`).toEqual([
      { wallpaper_id: 'wp_other' },
    ]);
  });

  it('announces a repeated erasure once and forgets the announcement after publication', async () => {
    await create('owner', 'ada');
    await erase();
    const pending = () => run(MaintenanceStore.use((store) => store.pendingEvents()));
    const [announcement] = await pending();
    await erase();
    expect(await pending()).toEqual([announcement]);
    await run(
      MaintenanceStore.use((store) => store.markPublished(announcement?.id ?? '', new Date()))
    );
    expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1 });
  });

  it('fences a User without a Profile and announces nothing', async () => {
    await erase();
    expect(await create('owner', 'ada')).toBeNull();
    expect(await run(MaintenanceStore.use((store) => store.pendingEvents()))).toEqual([]);
  });

  it('drops late facts about an erased User', async () => {
    await create('owner', 'ada');
    await erase();
    await run(
      MaintenanceStore.use((store) =>
        store.recordWallpaperOwnership({ wallpaperId: 'wp_late', profileId: 'owner' })
      )
    );
    expect(await sql`select wallpaper_id from wallpaper_ownership`).toEqual([]);
  });

  it('never leaves a Profile behind when creation and erasure compete', async () => {
    for (let round = 0; round < 10; round++) {
      const profileId = `racer_${round}`;
      await Promise.all([create(profileId, `racer-${round}`), erase(profileId)]);
      expect(await run(ProfileStore.use((store) => store.read(profileId, now)))).toBeNull();
      expect(await create(profileId, `late-${round}`)).toBeNull();
    }
  });

  describe('Asset-managed pictures', () => {
    beforeEach(async () => {
      await create('owner', 'ada');
    });
    const begin = async () => {
      const result = await attachments((s) => s.begin({ profileId: 'owner' }, 'private-key', 1));
      if (result.kind !== 'attachment') throw new Error(result.kind);
      return result.attachment;
    };
    const publishAll = async () => {
      const publications = await claimPublications();
      for (const publication of publications)
        await run(AttachmentDelivery.use((delivery) => delivery.complete(publication)));
      return publications;
    };
    const result = (
      attachment: PictureAttachment,
      operation: 'create' | 'delete',
      outcome: 'created' | 'deleted' | 'rejected',
      assetId: string | null = 'asset-1'
    ) =>
      attachments((service) =>
        service.assetResult({
          attachmentId: attachment.id,
          commandId: operation === 'create' ? attachment.commandId : attachment.deleteCommandId,
          causationId:
            operation === 'create' ? attachment.creationEventId : attachment.deletionEventId,
          outcome,
          assetId,
        })
      );
    const deletionOf = (attachment: PictureAttachment) => ({
      id: attachment.deletionEventId,
      destination: 'asset-delete',
      event: {
        type: 'asset.command.delete',
        data: {
          commandId: attachment.deleteCommandId,
          applicationReference: attachment.id,
          assetId: 'asset-1',
        },
      },
    });

    it('deletes an attached picture and forgets it once Asset confirms', async () => {
      const attachment = await begin();
      await publishAll();
      await result(attachment, 'create', 'created');
      await attachments((s) =>
        s.expectSource({ profileId: 'owner' }, attachment.id, {
          candidateId: 'private-candidate',
          intentId: 'edit',
        })
      );
      await attachments((s) =>
        s.sourceAccepted({
          assetId: 'asset-1',
          candidateId: 'private-candidate',
          intentId: 'edit',
          sourceId: 'source',
          defaultSourceId: 'source',
          initialAnalysisSourceId: 'source',
          occurrenceId: 'accepted',
        })
      );
      expect(await run(ProfileStore.use((store) => store.read('owner', now)))).toMatchObject({
        pictureAssetId: 'asset-1',
      });

      await erase();

      expect(await rowsMentioning('private-')).toEqual({});
      expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1, outbox_events: 1 });
      expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
      expect(await result(attachment, 'delete', 'deleted')).toBe('applied');
      expect(await rowsMentioning(attachment.id)).toEqual({});
      expect(await result(attachment, 'delete', 'deleted')).toBe('ignored');
    });

    it('deletes an Asset whose creation Asset confirms after the erasure', async () => {
      const attachment = await begin();
      await publishAll();
      await erase();
      expect(await claimPublications()).toEqual([]);
      expect(await result(attachment, 'create', 'created')).toBe('applied');
      expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
      expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1, outbox_events: 1 });
    });

    it('still deletes the Asset when both sent commands were pruned', async () => {
      const prune = () =>
        run(
          MaintenanceStore.use((store) =>
            store.prunePublishedAttachments(new Date(Date.now() + 86_400_000))
          )
        );
      const attachment = await begin();
      await publishAll();
      expect(await prune()).toBe(1);
      await erase();
      expect(await result(attachment, 'create', 'created')).toBe('applied');
      expect(await prune()).toBe(0);
      expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
      expect(await prune()).toBe(1);
      expect(await result(attachment, 'delete', 'deleted')).toBe('applied');
      expect(await rowsMentioning(attachment.id)).toEqual({});
    });

    it('forgets a sent creation that Asset rejects after the erasure', async () => {
      const attachment = await begin();
      await publishAll();
      await erase();
      expect(await result(attachment, 'create', 'rejected', null)).toBe('applied');
      expect(await rowsMentioning(attachment.id)).toEqual({});
    });

    it('withdraws a creation that was never sent', async () => {
      const attachment = await begin();
      await erase();
      expect(await claimPublications()).toEqual([]);
      expect(await rowsMentioning(attachment.id)).toEqual({});
    });

    it('settles a creation that was being published during the erasure', async () => {
      const attachment = await begin();
      const [publication] = await claimPublications();
      if (!publication) throw new Error('fixture publication missing');
      await erase();
      await run(AttachmentDelivery.use((delivery) => delivery.complete(publication)));
      expect(await result(attachment, 'create', 'created')).toBe('applied');
      expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
    });

    it('refuses new attachments and hides the remaining one', async () => {
      const attachment = await begin();
      await publishAll();
      await erase();
      const owner = { profileId: 'owner' };
      expect(await attachments((s) => s.begin(owner, 'next', 1))).toEqual({ kind: 'unavailable' });
      expect(await attachments((s) => s.get(owner, attachment.id))).toEqual({
        kind: 'unavailable',
      });
    });

    describe('that a Clerk import is saving', () => {
      const imports = <A>(use: (store: PictureImportStore) => Effect.Effect<A, unknown>) =>
        run(PictureImportStore.use(use));
      const owner = { profileId: 'owner' };
      /** The worker that holds this claim may still be running when the User is erased. */
      const beginImport = async () => {
        await sql`insert into profile_picture_imports (profile_id, source_url, next_attempt_at)
          values ('owner', 'https://img.clerk.com/private', ${now.toISOString()})`;
        const job = await imports((store) => store.claim('owner', now, 60_000));
        if (!job) throw new Error('fixture claim missing');
        const begun = await attachments((service) => service.beginImport(job));
        if (begun.kind !== 'attachment') throw new Error(begun.kind);
        return { job, attachment: begun.attachment };
      };

      it('withdraws an import whose Asset was never requested', async () => {
        const { attachment } = await beginImport();
        await erase();
        expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1, outbox_events: 1 });
        expect(await rowsMentioning('img.clerk.com')).toEqual({});
        expect(await rowsMentioning(attachment.id)).toEqual({});
        expect(await claimPublications()).toEqual([]);
      });

      it('deletes the Asset that Asset creates after the erasure', async () => {
        const { attachment } = await beginImport();
        await publishAll();
        await erase();
        expect(await result(attachment, 'create', 'created')).toBe('applied');
        expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
        expect(await result(attachment, 'delete', 'deleted')).toBe('applied');
        expect(await rowsMentioning(attachment.id)).toEqual({});
      });

      it('deletes the Asset it created and gives its running worker nothing to finish', async () => {
        const { job, attachment } = await beginImport();
        await publishAll();
        await result(attachment, 'create', 'created');
        const source = { candidateId: 'candidate', intentId: attachment.id };
        await attachments((service) => service.expectSource(owner, attachment.id, source));

        await erase();

        expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1, outbox_events: 1 });
        expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
        expect(await attachments((service) => service.beginImport(job))).toEqual({
          kind: 'conflict',
        });
        expect(
          await attachments((service) => service.expectSource(owner, attachment.id, source))
        ).toEqual({ kind: 'unavailable' });
        await attachments((service) =>
          service.sourceAccepted({
            assetId: 'asset-1',
            ...source,
            sourceId: 'source',
            defaultSourceId: 'source',
            initialAnalysisSourceId: 'source',
            occurrenceId: 'accepted',
          })
        );
        await imports((store) => store.reschedule(job, { at: now, attempts: 1, retrying: true }));
        await imports((store) => store.end(job));
        expect(await imports((store) => store.due(new Date(now.getTime() + 120_000)))).toEqual([]);
        expect(await create('owner', 'ada', 'https://img.clerk.com/private')).toBeNull();
        expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1, outbox_events: 1 });
        expect(await result(attachment, 'delete', 'deleted')).toBe('applied');
        expect(await rowsMentioning(attachment.id)).toEqual({});
      });
    });
  });
});
