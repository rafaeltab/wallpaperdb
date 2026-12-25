import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { type Effect, Layer, ManagedRuntime } from 'effect';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import { attachmentPostgresLayer } from '../src/adapters/picture-attachments/index.js';
import {
  type PictureAttachment,
  PictureAttachments,
  pictureAttachmentsLayer,
} from '../src/capabilities/picture-attachments/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const evidenceRetentionDays = 7;
const owner = { profileId: 'owner' };
const source = { candidateId: 'candidate-A', intentId: 'edit-A' };

describe('attaching an Asset to a Profile', drivenAdapterIntegrationTests, () => {
  let container: StartedPostgreSqlContainer;
  let sql: ReturnType<typeof postgres>;
  let runtime: ManagedRuntime.ManagedRuntime<PictureAttachments, unknown>;
  const run = <A, E>(use: (attachments: PictureAttachments) => Effect.Effect<A, E>) =>
    runtime.runPromise(PictureAttachments.use(use));

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const databaseUrl = container.getConnectionUri().replace('localhost', '127.0.0.1');
    sql = postgres(databaseUrl);
    await migrate(drizzle(sql), { migrationsFolder: './drizzle' });
    runtime = ManagedRuntime.make(
      pictureAttachmentsLayer.pipe(
        Layer.provide(
          attachmentPostgresLayer({
            maxAttempts: 2,
            retryDelayMs: 1,
            leaseMs: 1000,
            profileEvidenceRetentionDays: evidenceRetentionDays,
          })
        ),
        Layer.provide(databaseLayer({ databaseUrl }))
      )
    );
  });
  beforeEach(async () => {
    await sql`truncate profiles,handle_claims,outbox_events cascade`;
    await sql`insert into profiles(id,display_name,handle) values ('owner','Owner','owner')`;
    await sql`insert into handle_claims(handle,profile_id,kind) values ('owner','owner','profile')`;
    await sql`insert into profile_picture_assets
      (id,profile_id,storage_bucket,storage_key,mime_type,width,height,file_size_bytes,state)
      values ('pic_old','owner','profile-pictures','owner/pic_old.webp','image/webp',512,512,9,'active')`;
    await sql`update profiles set picture_asset_id='pic_old'`;
  });
  afterAll(async () => {
    await runtime?.dispose();
    await sql?.end();
    await container?.stop();
  });

  /** Reserves an attachment and registers its Source, so only Asset's confirmation is missing. */
  async function awaitConfirmation(): Promise<PictureAttachment> {
    const started = await run((s) => s.begin(owner, 'first', 1));
    if (started.kind !== 'attachment') throw new Error(started.kind);
    const { attachment } = started;
    await run((s) =>
      s.assetResult({
        attachmentId: attachment.id,
        commandId: attachment.commandId,
        causationId: attachment.creationEventId,
        outcome: 'created',
        assetId: 'asset-A',
      })
    );
    await run((s) => s.expectSource(owner, attachment.id, source));
    return attachment;
  }
  const confirm = () =>
    run((s) =>
      s.sourceAccepted({
        ...source,
        assetId: 'asset-A',
        sourceId: 'source-A',
        defaultSourceId: 'source-A',
        initialAnalysisSourceId: 'source-A',
        occurrenceId: 'accepted-A',
      })
    );
  const profile = () => sql`select picture_asset_id,version from profiles`;
  const oldPicture = () => sql`
    select state,extract(day from expires_at - retired_at)::int as retained_days
    from profile_picture_assets where id='pic_old'`;
  const untouched = {
    profile: [{ picture_asset_id: 'pic_old', version: 1 }],
    oldPicture: [{ state: 'active', retained_days: null }],
  };

  it('keeps a picture in the old storage until the Asset is attached, then retires it', async () => {
    await awaitConfirmation();
    expect(await profile()).toEqual(untouched.profile);
    expect(await oldPicture()).toEqual(untouched.oldPicture);

    expect(await confirm()).toBe('applied');
    expect(await profile()).toEqual([{ picture_asset_id: 'asset-A', version: 2 }]);
    expect(await oldPicture()).toEqual([
      { state: 'retired', retained_days: evidenceRetentionDays },
    ]);
    const [event] = await sql`select payload from outbox_events`;
    expect(event.payload).toMatchObject({
      profile: { pictureAssetId: 'asset-A', version: 2 },
      change: { type: 'picture-changed', before: 'pic_old', after: 'asset-A', asset: null },
    });
  });

  it('keeps a picture in the old storage when the attachment is cancelled', async () => {
    const attachment = await awaitConfirmation();
    await run((s) => s.cancel(owner, attachment.id));
    expect(await confirm()).toBe('ignored');
    expect(await profile()).toEqual(untouched.profile);
    expect(await oldPicture()).toEqual(untouched.oldPicture);
  });

  it('refuses another attachment once the Profile has an Asset', async () => {
    await awaitConfirmation();
    await confirm();
    expect(await run((s) => s.begin(owner, 'second', 2))).toEqual({ kind: 'conflict' });
  });
});
