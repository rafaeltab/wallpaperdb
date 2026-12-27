import { it } from '@effect/vitest';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { OpenSearchStartupError } from '../../src/adapters/opensearch/index.js';
import { backfillStoreContract } from '../dsl/contracts/backfill-store-contract.js';
import { gatewayDsl } from '../dsl/index.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('OpenSearch backfill runs', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect({ acquire: false }), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  const profiles = { profiles: ['profiles'] };

  backfillStoreContract(
    Effect.suspend(() => {
      const options = store.nextCatalogueOptions();
      // The first build requires only `profiles`; `extras` is registered later.
      return Effect.scoped(store.openBackfillStore({ ...options, backfills: profiles })).pipe(
        Effect.andThen(
          store.openBackfillStore({ ...options, backfills: { profiles: ['profiles', 'extras'] } })
        )
      );
    })
  );

  it.effect('does not require a new backfill for an index that already exists', () =>
    Effect.gen(function* () {
      const options = store.nextCatalogueOptions();
      expect((yield* store.openBackfillStore(options)).required).toEqual([]);
      expect(
        (yield* store.openBackfillStore({ ...options, backfills: profiles })).required
      ).toEqual([]);
    })
  );

  it.effect('keeps a backfill required when the deployment no longer knows it', () =>
    Effect.gen(function* () {
      const options = store.nextCatalogueOptions();
      yield* store.openBackfillStore({ ...options, backfills: profiles });
      const opened = yield* store.openBackfillStore(options);
      expect(opened.required).toEqual(['profiles']);
      expect((yield* opened.records(['profiles'])).size).toBe(0);
    })
  );

  it.effect('requires the backfill again after the index was deleted', () =>
    Effect.gen(function* () {
      const options = { ...store.nextCatalogueOptions(), backfills: profiles };
      const first = yield* store.openBackfillStore(options);
      const run = { id: 'a', now: '2026-01-01T00:00:00.000Z' };
      yield* first.claim('profiles', { ...run, abandonedBefore: run.now });
      yield* first.report('profiles', { ...run, pages: 1, facts: 1 }, {});
      expect((yield* first.records(['profiles'])).size).toBe(1);

      yield* Effect.promise(() => store.client.indices.delete({ index: options.profileIndex }));
      const second = yield* store.openBackfillStore(options);
      expect(second.required).toEqual(['profiles']);
      expect((yield* second.records(['profiles'])).size).toBe(0);
    })
  );

  it.effect('remembers per index that the live events caught up', () =>
    Effect.gen(function* () {
      const options = store.nextCatalogueOptions();
      const first = yield* store.openBackfillStore(options);
      expect(first.caughtUp).toBe(false);
      expect((yield* store.openBackfillStore(options)).caughtUp).toBe(false);

      yield* first.markCaughtUp('2026-01-01T00:00:00.000Z');
      expect((yield* store.openBackfillStore(options)).caughtUp).toBe(true);

      const recreated = { ...options, profileIndex: store.nextCatalogueOptions().profileIndex };
      expect((yield* store.openBackfillStore(recreated)).caughtUp).toBe(false);
    })
  );

  it.effect('refuses to start on an index of another projection version', () =>
    Effect.gen(function* () {
      const first = store.nextCatalogueOptions();
      yield* store.openBackfillStore(first);
      for (const shared of [
        { wallpaperIndex: first.wallpaperIndex },
        { profileIndex: first.profileIndex },
        { assetColorsIndex: first.assetColorsIndex },
        { assetCapabilitiesIndex: first.assetCapabilitiesIndex },
      ]) {
        const error = yield* store.refuseBackfillStore({
          ...store.nextCatalogueOptions(),
          ...shared,
          projectionVersion: 2,
        });
        expect(error).toBeInstanceOf(OpenSearchStartupError);
        expect(error.diagnostic).toMatchObject({
          code: 'IndexOfAnotherProjectionVersion',
          index: Object.values(shared)[0],
        });
      }
      const second = { ...store.nextCatalogueOptions(), projectionVersion: 2 };
      yield* store.openBackfillStore(second);
      yield* store.openBackfillStore(second);
      expect(
        (yield* store.refuseBackfillStore({ ...second, projectionVersion: 1 })).diagnostic.code
      ).toBe('IndexOfAnotherProjectionVersion');
    })
  );

  it.effect('treats an index from before versions were recorded as version 1', () =>
    Effect.gen(function* () {
      const options = { ...store.nextCatalogueOptions(), backfills: profiles };
      const { wallpaperIndex, profileIndex } = options;
      yield* store.openBackfillStore({ ...store.nextCatalogueOptions(), wallpaperIndex });
      const { body } = yield* Effect.promise(() =>
        store.client.indices.getMapping({ index: wallpaperIndex })
      );
      yield* Effect.promise(() => store.client.indices.delete({ index: wallpaperIndex }));
      const { _meta, ...mappings } = body[wallpaperIndex].mappings;
      yield* Effect.promise(() =>
        store.client.indices.create({
          index: wallpaperIndex,
          body: { settings: { 'index.mapping.total_fields.limit': 10100 }, mappings },
        })
      );
      yield* Effect.promise(() => store.client.indices.create({ index: profileIndex }));

      const opened = yield* store.openBackfillStore(options);
      expect(opened.required).toEqual([]);
      expect(opened.caughtUp).toBe(true);
      const run = { id: 'a', now: '2026-01-01T00:00:00.000Z' };
      expect(yield* opened.claim('profiles', { ...run, abandonedBefore: run.now })).toBe(true);

      const error = yield* store.refuseBackfillStore({
        ...store.nextCatalogueOptions(),
        profileIndex: options.profileIndex,
        projectionVersion: 2,
      });
      expect(error.diagnostic).toMatchObject({
        code: 'IndexOfAnotherProjectionVersion',
        index: options.profileIndex,
      });
    })
  );
});
