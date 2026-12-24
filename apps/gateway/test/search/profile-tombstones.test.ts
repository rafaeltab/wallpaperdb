import { it as effectIt } from '@effect/vitest';
import { Client } from '@opensearch-project/opensearch';
import { OpenSearchContainer } from '@wallpaperdb/testcontainers';
import { DateTime, Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deleted,
  profile,
  profileTombstoneContract,
  published,
} from '../helpers/profile-tombstone-contract.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../search-fixture.js';

describe('OpenSearch Profile tombstones', drivenAdapterIntegrationTests, () => {
  const empty = Effect.gen(function* () {
    const indices = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const fixture = createSearchFixture();
        await fixture.connect();
        return fixture;
      }),
      (fixture) => Effect.promise(() => fixture.destroy())
    );
    const catalogue = yield* Effect.acquireRelease(
      Effect.promise(() => acquireSearchFixture(indices.options)),
      (fixture) => Effect.promise(() => fixture.dispose())
    );
    return {
      ...catalogue,
      indices,
      read: (id: string) => catalogue.adapter.read.profile(id),
    };
  });
  beforeAll(() => createSearchFixture().connect(), searchSetupTimeout);

  profileTombstoneContract(empty);

  effectIt.effect('hides a deleted Profile from every read and keeps no other Profile data', () =>
    Effect.gen(function* () {
      const { adapter, project, indices } = yield* empty;
      const erased = profile('erased', 2, {
        aliases: [{ handle: 'former-handle', claimGeneration: 1 }],
      });
      const other = profile('other', 1);
      yield* project.record(published(erased));
      yield* project.record(published(other));
      const reads = Effect.gen(function* () {
        const search = (query: string) =>
          adapter.read
            .searchProfiles({ query, size: 10 })
            .pipe(Effect.map(({ entries }) => entries.map((entry) => entry.profile.id)));
        return {
          byId: yield* adapter.read.profile(erased.id),
          byHandle: yield* adapter.read.profileByHandle(erased.handle),
          byAlias: yield* adapter.read.profileByHandle('former-handle'),
          batch: yield* adapter.read.profiles([erased.id, other.id]),
          searches: [
            yield* search(erased.handle),
            yield* search('former-handle'),
            yield* search('erased'),
          ],
        };
      });
      expect(yield* reads).toEqual({
        byId: erased,
        byHandle: erased,
        byAlias: erased,
        batch: [erased, other],
        searches: [['erased'], ['erased'], ['erased']],
      });
      yield* project.record(deleted(erased.id, 3));
      expect(yield* reads).toEqual({
        byId: null,
        byHandle: null,
        byAlias: null,
        batch: [null, other],
        searches: [[], [], []],
      });
      const client = new Client({ node: indices.options.url });
      const stored = yield* Effect.promise(() =>
        client.get({ index: indices.options.profileIndex, id: erased.id })
      ).pipe(Effect.ensuring(Effect.promise(() => client.close())));
      expect(stored.body._source).toEqual({
        id: erased.id,
        version: 3,
        deletedAt: DateTime.formatIso(yield* DateTime.now),
      });
    })
  );
});

describe('OpenSearch restart after a Profile deletion', drivenAdapterIntegrationTests, () => {
  // The shared server can't restart while other suites use it.
  let container: Awaited<ReturnType<OpenSearchContainer['start']>>;
  beforeAll(async () => {
    container = await new OpenSearchContainer('opensearchproject/opensearch:2')
      .withSecurityEnabled(false)
      .start();
  }, searchSetupTimeout);
  afterAll(async () => {
    await container?.stop();
  });
  const options = () => ({ url: container.getHttpUrl('host'), profileIndex: 'profiles' });

  it('still rejects an older snapshot after a flush and a restart', async () => {
    const before = await acquireSearchFixture(options());
    try {
      await Effect.runPromise(before.project.record(published(profile('erased', 1))));
      await Effect.runPromise(before.project.record(deleted('erased', 3)));
    } finally {
      await before.dispose();
    }
    const client = new Client({ node: options().url });
    await client.indices.flush({ index: 'profiles', force: true });
    await client.close();

    await container.restart();

    const after = await acquireSearchFixture(options());
    try {
      expect(
        await Effect.runPromise(after.project.record(published(profile('erased', 2))))
      ).toEqual({ _tag: 'Ignored' });
      expect(await Effect.runPromise(after.adapter.read.profile('erased'))).toBeNull();
    } finally {
      await after.dispose();
    }
  }, 240_000);
});
