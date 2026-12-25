import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { databaseLayer } from '../src/adapters/database/index.js';
import { profileStoreLayer } from '../src/adapters/profiles/index.js';
import {
  Profiles,
  profilesLayer,
  Identities,
  type ProfileOutcome,
} from '../src/capabilities/profile/index.js';
import type { Config } from '../src/config.js';
import { serviceCompositionTests } from './helpers/tags.js';

const migrations = join(dirname(fileURLToPath(import.meta.url)), '../drizzle');

describe('Profile picture transactions and recovery', serviceCompositionTests, () => {
  let postgresContainer: StartedPostgreSqlContainer;
  let sql: ReturnType<typeof postgres>;
  let config: Config;
  let initialImageUrl: string | undefined;
  let runtime: ReturnType<typeof makeRuntime>;
  function makeRuntime() {
    const database = databaseLayer({ databaseUrl: config.databaseUrl });
    const profile = profilesLayer(config).pipe(
      Layer.provide(
        Layer.mergeAll(
          profileStoreLayer(config).pipe(Layer.provide(database)),
          Layer.succeed(Identities, {
            getIdentity: () =>
              Effect.succeed({
                displayName: 'Picture Owner',
                firstName: null,
                lastName: null,
                imageUrl: initialImageUrl,
              }),
          })
        )
      )
    );
    return ManagedRuntime.make(profile);
  }

  beforeAll(async () => {
    postgresContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
    sql = postgres(postgresContainer.getConnectionUri(), { max: 10 });
    for (const path of readdirSync(migrations)
      .filter((path) => path.endsWith('.sql'))
      .sort()) {
      await sql.unsafe(readFileSync(join(migrations, path), 'utf8'));
    }
    config = {
      port: 3009,
      nodeEnv: 'test',
      databaseUrl: postgresContainer.getConnectionUri(),
      natsUrl: 'nats://unused',
      natsStream: 'WALLPAPER',
      otelServiceName: 'user-picture-test',
      profileHandleMinLength: 1,
      profileHandleMaxLength: 20,
      profileDisplayNameMaxLength: 80,
      profileBiographyMaxLength: 5000,
      profileRetainedAliasLimit: 3,
      profileEvidenceRetentionDays: 30,
      profilePictureMaxBytes: 5 * 1024 * 1024,
      profilePictureMaxPixels: 16_000_000,
      profilePictureMaxDecodedBytes: 64 * 1024 * 1024,
      profilePictureImportTimeoutMs: 10_000,
      profilePictureImportHosts: ['img.clerk.com', 'images.clerk.dev'],
    };
    runtime = makeRuntime();
  });

  beforeEach(async () => {
    initialImageUrl = undefined;
    await sql`truncate table outbox_events, handle_claims, profiles cascade`;
  });
  afterAll(async () => {
    await runtime?.dispose();
    await sql?.end();
    await postgresContainer?.stop();
  });

  const profileResult = (result: ProfileOutcome) => {
    if (result._tag === 'Rejected') throw new Error(result.message);
    return result.profile;
  };
  const ensure = (profileId = 'user_picture') =>
    runtime
      .runPromise(Effect.flatMap(Profiles, (profiles) => profiles.ensure({ profileId })))
      .then(profileResult);
  const removeOutcome = (version: number, profileId = 'user_picture') =>
    runtime.runPromise(
      Effect.flatMap(Profiles, (profiles) => profiles.removePicture({ profileId }, version))
    );
  const remove = (version: number, profileId = 'user_picture') =>
    removeOutcome(version, profileId).then(profileResult);

  it('keeps manual picture removal scoped to the authenticated Profile', async () => {
    const first = await ensure();
    const second = await ensure('other_owner');
    await sql`update profiles set picture_asset_id = 'asset_first', version = 2 where id = ${first.id}`;
    const otherCommand = await remove(second.version, second.id);
    expect(otherCommand.id).toBe(second.id);
    expect(await ensure()).toMatchObject({ pictureAssetId: 'asset_first', version: 2 });
  });

  it('keeps the initial import when the event of a manual removal fails', async () => {
    initialImageUrl = 'https://img.clerk.com/initial-picture';
    const pending = await ensure();
    await sql.unsafe(
      `create function reject_picture_event() returns trigger language plpgsql as $$ begin if NEW.payload->'change'->>'type' = 'picture-changed' then raise exception 'picture event rejected'; end if; return NEW; end $$`
    );
    await sql.unsafe(
      `create trigger reject_picture_event before insert on outbox_events for each row execute function reject_picture_event()`
    );
    try {
      await expect(remove(pending.version)).rejects.toMatchObject({ _tag: 'ProfileUnavailable' });
      expect(await ensure()).toEqual(pending);
      expect(await sql`select source_url, status from profile_picture_imports`).toEqual([
        { source_url: initialImageUrl, status: 'pending' },
      ]);
    } finally {
      await sql.unsafe('drop trigger reject_picture_event on outbox_events');
      await sql.unsafe('drop function reject_picture_event()');
    }
  });

  it('ends Clerk picture ownership atomically on manual removal', async () => {
    initialImageUrl = 'https://img.clerk.com/initial-picture';
    const pending = await ensure();
    const manual = await remove(pending.version);
    expect(manual).toMatchObject({
      version: pending.version + 1,
      pictureImportStatus: 'complete',
      pictureAssetId: null,
    });
    const [job] = await sql`select * from profile_picture_imports where profile_id = ${pending.id}`;
    expect(job).toMatchObject({
      status: 'complete',
      source_url: null,
      lease_token: null,
      lease_until: null,
    });
    const [event] =
      await sql`select payload from outbox_events where payload->'change'->>'type' = 'picture-changed'`;
    expect(event.payload).toMatchObject({
      change: {
        type: 'picture-changed',
        before: null,
        after: null,
        source: 'remove',
        asset: null,
      },
      profile: { version: manual.version },
    });
  });

  it('captures the initial Clerk picture privately without downloading or blocking Profile creation', async () => {
    initialImageUrl = 'https://img.clerk.com/initial-picture?private=initial-secret';
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Image service unavailable'));
    try {
      const profile = await ensure();
      expect(profile).toMatchObject({
        pictureAssetId: null,
        pictureImportStatus: 'pending',
        version: 1,
      });
      expect(fetcher).not.toHaveBeenCalled();
      const [job] =
        await sql`select * from profile_picture_imports where profile_id = ${profile.id}`;
      expect(job).toMatchObject({ source_url: initialImageUrl, status: 'pending', attempts: 0 });
      initialImageUrl = 'https://img.clerk.com/later-picture';
      expect(await ensure()).toEqual(profile);
      expect(
        (
          await sql`select source_url from profile_picture_imports where profile_id = ${profile.id}`
        )[0].source_url
      ).toBe(job.source_url);
      expect(JSON.stringify(profile)).not.toContain('initial-secret');
      expect(JSON.stringify(await sql`select payload from outbox_events`)).not.toContain(
        'initial-secret'
      );
    } finally {
      fetcher.mockRestore();
    }
  });

  it('rejects stale picture removal with a version conflict and publishes null on current removal', async () => {
    const original = await ensure();
    await sql`update profiles set picture_asset_id = 'asset_current', version = 2 where id = ${original.id}`;
    expect(await removeOutcome(original.version)).toMatchObject({
      _tag: 'Rejected',
      reason: 'version-conflict',
    });
    const removed = await remove(2);
    expect(removed).toMatchObject({
      pictureAssetId: null,
      pictureImportStatus: 'complete',
      version: 3,
    });
    expect(await ensure()).toEqual(removed);
    const [event] =
      await sql`select payload from outbox_events where payload->'change'->>'source' = 'remove'`;
    expect(event.payload).toMatchObject({
      change: {
        type: 'picture-changed',
        source: 'remove',
        before: 'asset_current',
        after: null,
        asset: null,
      },
      profile: { pictureAssetId: null, version: 3, aliases: removed.aliases },
    });
    expect(await remove(removed.version)).toEqual(removed);
  });
});
