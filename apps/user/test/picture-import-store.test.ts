import { inspect } from 'node:util';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Effect, Layer, Logger, ManagedRuntime } from 'effect';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import { attachmentPostgresLayer } from '../src/adapters/picture-attachments/index.js';
import { pictureImportStoreLayer } from '../src/adapters/picture-imports/index.js';
import { profileStoreLayer } from '../src/adapters/profiles/index.js';
import {
  type PictureAttachment,
  PictureAttachments,
  pictureAttachmentsLayer,
} from '../src/capabilities/picture-attachments/index.js';
import {
  type PictureImport,
  PictureImportStore,
} from '../src/capabilities/picture-imports/index.js';
import { Identities, Profiles, profilesLayer } from '../src/capabilities/profile/index.js';
import { profilePolicy } from './helpers/profiles.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const owner = { profileId: 'owner' };
const source = { candidateId: 'candidate-A', intentId: 'edit-A' };

describe('Picture import persistence', drivenAdapterIntegrationTests, () => {
  let container: StartedPostgreSqlContainer;
  let sql: ReturnType<typeof postgres>;
  let runtime: ManagedRuntime.ManagedRuntime<
    PictureImportStore | PictureAttachments | Profiles,
    unknown
  >;
  const now = new Date('2030-01-01T00:00:00Z');
  const run = <A>(operation: (store: PictureImportStore) => Effect.Effect<A, unknown>) =>
    runtime.runPromise(PictureImportStore.use(operation));
  const attachments = <A>(use: (service: PictureAttachments) => Effect.Effect<A, unknown>) =>
    runtime.runPromise(PictureAttachments.use(use));
  const adopt = (assetId: string | null, version: number) =>
    runtime.runPromise(Profiles.use((service) => service.adoptPicture(owner, assetId, version)));

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const databaseUrl = container.getConnectionUri();
    sql = postgres(databaseUrl);
    // Drizzle changes how its client writes dates, so it gets its own.
    const migrating = postgres(databaseUrl);
    await migrate(drizzle(migrating), { migrationsFolder: './drizzle' });
    await migrating.end();
    runtime = ManagedRuntime.make(
      Layer.mergeAll(
        pictureImportStoreLayer,
        pictureAttachmentsLayer.pipe(
          Layer.provide(
            attachmentPostgresLayer({
              maxAttempts: 2,
              retryDelayMs: 1,
              leaseMs: 1000,
              profileEvidenceRetentionDays: 7,
            })
          )
        ),
        profilesLayer(profilePolicy).pipe(
          Layer.provide(
            Layer.merge(
              profileStoreLayer(profilePolicy),
              Layer.succeed(Identities, { getIdentity: () => Effect.die('Unexpected lookup') })
            )
          )
        )
      ).pipe(Layer.provide(databaseLayer({ databaseUrl })))
    );
  });
  beforeEach(async () => {
    await sql`truncate profiles, outbox_events cascade`;
    await sql`insert into profiles (id, display_name, handle) values ('owner','Owner','owner')`;
    await sql`insert into handle_claims (handle, profile_id, kind) values ('owner','owner','profile')`;
  });
  afterAll(async () => {
    await runtime?.dispose();
    await sql?.end();
    await container?.stop();
  });

  it('pages due imports in stable deadline order without revisiting an earlier failing batch', async () => {
    await sql`insert into profiles(id, display_name, handle) select 'import_' || lpad(i::text, 3, '0'), 'Import', 'import_' || lpad(i::text, 3, '0') from generate_series(0, 102) i`;
    await sql`insert into profile_picture_imports(profile_id, source_url, next_attempt_at) select id, 'https://img.clerk.com/source', ${now} from profiles where id like 'import_%'`;
    await sql`update profile_picture_imports set lease_until = ${new Date(now.getTime() + 1000)} where profile_id = 'import_102'`;
    const first = await run((store) => store.due(now));
    expect(first).toHaveLength(100);
    expect(first[0]).toEqual({ profileId: 'import_000', nextAttemptAt: now });
    const cursor = first.at(-1);
    if (!cursor) throw new Error('Expected a full import page');
    expect(cursor.profileId).toBe('import_099');
    // Nothing was claimed: a poisoned first page must not prevent later discovery.
    expect(await run((store) => store.due(now, cursor))).toEqual([
      { profileId: 'import_100', nextAttemptAt: now },
      { profileId: 'import_101', nextAttemptAt: now },
    ]);
    expect(await run((store) => store.due(now))).toEqual(first);
  });

  it('fences retry writes after a later replica replaces the import lease', async () => {
    await sql`insert into profile_picture_imports(profile_id, source_url, next_attempt_at) values ('owner', 'https://img.clerk.com/private', ${now})`;
    const first = await run((store) => store.claim('owner', now, 1000));
    expect(first).toMatchObject({ profileId: 'owner', attempts: 0 });
    expect(await run((store) => store.claim('owner', now, 1000))).toBeNull();
    const second = await run((store) => store.claim('owner', new Date(now.getTime() + 1000), 1000));
    expect(second).toMatchObject({ profileId: 'owner', attempts: 1 });
    if (!first || !second) throw new Error('Expected both lease generations');
    expect(second.leaseToken).not.toBe(first.leaseToken);
    await run((store) => store.end(first));
    expect(await sql`select source_url, lease_token from profile_picture_imports`).toEqual([
      { source_url: 'https://img.clerk.com/private', lease_token: second.leaseToken },
    ]);
    await run((store) => store.end(second));
    expect(
      await sql`select source_url, status, lease_token, lease_until from profile_picture_imports`
    ).toEqual([{ source_url: null, status: 'complete', lease_token: null, lease_until: null }]);
  });

  it('preserves diagnostic SQLSTATE without exposing captured source credentials in failures or logs', async () => {
    await sql`insert into profile_picture_imports(profile_id, source_url, next_attempt_at) values ('owner', 'https://img.clerk.com/private?token=private-credential', ${now})`;
    const job = await run((store) => store.claim('owner', now, 1000));
    if (!job) throw new Error('Expected an import claim');
    await sql.unsafe(
      `create function reject_import_retry() returns trigger language plpgsql as $$ begin raise exception 'Rejected source %', NEW.source_url; end $$`
    );
    await sql.unsafe(
      `create trigger reject_import_retry before update on profile_picture_imports for each row execute function reject_import_retry()`
    );
    const logs: unknown[] = [];
    try {
      const failure = await runtime
        .runPromise(
          PictureImportStore.use((store) =>
            store.reschedule(job, { at: now, attempts: 1, retrying: true })
          ).pipe(
            Effect.provide(
              Logger.layer([
                Logger.make(({ message }) => {
                  logs.push(message);
                }),
              ])
            )
          )
        )
        .catch((failure: unknown) => failure);
      expect(failure).toMatchObject({
        _tag: 'PictureImportUnavailable',
        cause: { sqlState: 'P0001' },
      });
      expect(inspect(failure, { depth: 10 })).not.toContain('private-credential');
      expect(inspect(logs, { depth: 10 })).not.toContain('private-credential');
      expect(inspect(logs, { depth: 10 })).toContain('P0001');
    } finally {
      await sql.unsafe('drop trigger reject_import_retry on profile_picture_imports');
      await sql.unsafe('drop function reject_import_retry()');
    }
  });

  const claimed = async (): Promise<PictureImport> => {
    await sql`insert into profile_picture_imports(profile_id, source_url, next_attempt_at) values ('owner', 'https://img.clerk.com/private', ${now})`;
    const job = await run((store) => store.claim('owner', now, 1000));
    if (!job) throw new Error('Expected an import claim');
    return job;
  };
  const imported = async (job: PictureImport): Promise<PictureAttachment> => {
    const begun = await attachments((service) => service.beginImport(job));
    if (begun.kind !== 'attachment') throw new Error(begun.kind);
    return begun.attachment;
  };
  const created = (attachment: PictureAttachment) =>
    attachments((service) =>
      service.assetResult({
        attachmentId: attachment.id,
        commandId: attachment.commandId,
        causationId: attachment.creationEventId,
        outcome: 'created',
        assetId: 'asset-A',
      })
    );
  const confirmed = () =>
    attachments((service) =>
      service.sourceAccepted({
        ...source,
        assetId: 'asset-A',
        sourceId: 'source-A',
        defaultSourceId: 'source-A',
        initialAnalysisSourceId: 'source-A',
        occurrenceId: 'accepted-A',
      })
    );
  const importRow = () =>
    sql`select status, source_url, lease_token, attempts from profile_picture_imports`;
  const deletions = () =>
    sql`select event->'data'->>'assetId' as asset from picture_attachment_outbox where destination = 'asset-delete'`;
  const attached = () => sql`select picture_asset_id, version from profiles`;
  const active = (job: PictureImport) => [
    {
      status: 'pending',
      source_url: 'https://img.clerk.com/private',
      lease_token: job.leaseToken,
      attempts: 1,
    },
  ];
  const ended = [
    expect.objectContaining({ status: 'complete', source_url: null, lease_token: null }),
  ];

  it('shows the owner a problem only when a retry reports one', async () => {
    const job = await claimed();
    await run((store) => store.reschedule(job, { at: now, attempts: 0, retrying: false }));
    const waiting = { source_url: 'https://img.clerk.com/private', lease_token: null };
    expect(await importRow()).toEqual([{ ...waiting, status: 'pending', attempts: 0 }]);
    const again = await run((store) => store.claim('owner', now, 1000));
    if (!again) throw new Error('Expected another claim');
    await run((store) => store.reschedule(again, { at: now, attempts: 1, retrying: true }));
    expect(await importRow()).toEqual([{ ...waiting, status: 'retrying', attempts: 1 }]);
  });

  it('attaches an imported picture as a Clerk import and completes the job', async () => {
    const job = await claimed();
    const attachment = await imported(job);
    await created(attachment);
    await attachments((service) => service.expectSource(owner, attachment.id, source));
    expect(await confirmed()).toBe('applied');
    expect(await attached()).toEqual([{ picture_asset_id: 'asset-A', version: 2 }]);
    expect(await importRow()).toEqual(ended);
    expect(await deletions()).toEqual([]);
    expect(await sql`select payload->'change' as change from outbox_events`).toEqual([
      {
        change: {
          type: 'picture-changed',
          before: null,
          after: 'asset-A',
          source: 'clerk-import',
          asset: null,
        },
      },
    ]);
    expect(await confirmed()).toBe('ignored');
    expect(await attachments((service) => service.beginImport(job))).toEqual({ kind: 'conflict' });
    expect(await sql`select id from picture_attachment_intents`).toHaveLength(1);
    expect(await sql`select id from profile_picture_assets`).toEqual([]);
  });

  it('attaches nothing when the Profile event cannot be recorded, and can repeat it', async () => {
    const job = await claimed();
    const attachment = await imported(job);
    await created(attachment);
    await attachments((service) => service.expectSource(owner, attachment.id, source));
    await sql.unsafe(
      `create function reject_picture_event() returns trigger language plpgsql as $$ begin raise exception 'rejected'; end $$`
    );
    await sql.unsafe(
      `create trigger reject_picture_event before insert on outbox_events for each row execute function reject_picture_event()`
    );
    try {
      await expect(confirmed()).rejects.toMatchObject({ _tag: 'AttachmentFailure' });
      expect(await attached()).toEqual([{ picture_asset_id: null, version: 1 }]);
      expect(await importRow()).toEqual(active(job));
    } finally {
      await sql.unsafe('drop trigger reject_picture_event on outbox_events');
      await sql.unsafe('drop function reject_picture_event()');
    }
    expect(await confirmed()).toBe('applied');
    expect(await importRow()).toEqual(ended);
  });

  it('never replaces a picture in the old storage', async () => {
    const job = await claimed();
    await sql`insert into profile_picture_assets
      (id, profile_id, storage_bucket, storage_key, mime_type, width, height, file_size_bytes, state)
      values ('pic_old', 'owner', 'profile-pictures', 'owner/pic_old.webp', 'image/webp', 512, 512, 9, 'active')`;
    await sql`update profiles set picture_asset_id = 'pic_old'`;
    expect(await attachments((service) => service.beginImport(job))).toEqual({ kind: 'conflict' });
    expect(await sql`select id from picture_attachment_intents`).toEqual([]);
    expect(await sql`select state from profile_picture_assets`).toEqual([{ state: 'active' }]);
  });

  it('never starts while an attachment of the owner is unfinished', async () => {
    const own = await attachments((service) => service.begin(owner, 'own', 1));
    if (own.kind !== 'attachment') throw new Error(own.kind);
    const job = await claimed();
    expect(await attachments((service) => service.beginImport(job))).toEqual({ kind: 'conflict' });
    await run((store) => store.end(job));
    expect(await sql`select id, state->>'state' as state from picture_attachment_intents`).toEqual([
      { id: own.attachment.id, state: 'creating-asset' },
    ]);
  });

  it('starts again at the new version after another Profile edit', async () => {
    const job = await claimed();
    const outdated = await imported(job);
    await created(outdated);
    await runtime.runPromise(
      Profiles.use((service) => service.updateDetails(owner, { displayName: 'Renamed' }, 1))
    );
    expect(await deletions()).toEqual([{ asset: 'asset-A' }]);
    expect(await importRow()).toEqual(active(job));
    const next = await imported(job);
    expect(next).toMatchObject({ expectedVersion: 2, state: 'creating-asset' });
    expect(next.id).not.toBe(outdated.id);
  });

  describe.each([
    { name: 'the import gives up', end: (job: PictureImport) => run((store) => store.end(job)) },
    { name: 'the owner removes the picture', end: () => adopt(null, 1) },
    {
      name: 'the owner uploads to the old storage',
      end: async () => {
        await sql`insert into profile_picture_assets
          (id, profile_id, storage_bucket, storage_key, mime_type, width, height, file_size_bytes, state, expires_at)
          values ('pic_new', 'owner', 'profile-pictures', 'owner/pic_new.webp', 'image/webp', 512, 512, 9, 'staged', now() + interval '1 day')`;
        await adopt('pic_new', 1);
      },
    },
    {
      name: 'the owner starts an attachment',
      end: () => attachments((service) => service.begin(owner, 'own', 1)),
    },
  ])('when $name', ({ end }) => {
    it('ends the import and deletes the Asset it created', async () => {
      const job = await claimed();
      const attachment = await imported(job);
      await created(attachment);
      await attachments((service) => service.expectSource(owner, attachment.id, source));
      await end(job);
      expect(await importRow()).toEqual(ended);
      expect(await deletions()).toEqual([{ asset: 'asset-A' }]);
      const settled = await attached();
      expect(await confirmed()).toBe('ignored');
      expect(await attached()).toEqual(settled);
      expect(await attachments((service) => service.beginImport(job))).toEqual({
        kind: 'conflict',
      });
    });

    it('deletes an Asset that is created afterwards', async () => {
      const job = await claimed();
      const attachment = await imported(job);
      await end(job);
      expect(await importRow()).toEqual(ended);
      expect(await deletions()).toEqual([]);
      await created(attachment);
      expect(await deletions()).toEqual([{ asset: 'asset-A' }]);
    });
  });

  it('keeps the attachment of a newer lease when an older one gives up', async () => {
    const job = await claimed();
    const attachment = await imported(job);
    await created(attachment);
    const newer = await run((store) => store.claim('owner', new Date(now.getTime() + 1000), 1000));
    if (!newer) throw new Error('Expected a newer lease');
    await run((store) => store.end(job));
    expect(await deletions()).toEqual([]);
    expect((await imported(newer)).id).toBe(attachment.id);
    expect(await attachments((service) => service.beginImport(job))).toEqual({ kind: 'conflict' });
  });
});
