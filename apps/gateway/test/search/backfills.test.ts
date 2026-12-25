import { Client } from '@opensearch-project/opensearch';
import { it } from '@effect/vitest';
import { Context, Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import {
  openSearchLayer,
  type OpenSearchGatewayOptions,
  OpenSearchStartupError,
} from '../../src/adapters/opensearch/index.js';
import { BackfillStore } from '../../src/capabilities/backfill/index.js';
import { backfillStoreContract } from '../helpers/backfill-store-contract.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import { createSearchFixture, searchSetupTimeout } from '../search-fixture.js';

describe('OpenSearch backfill runs', drivenAdapterIntegrationTests, () => {
  const search = createSearchFixture();
  beforeAll(() => search.connect(), searchSetupTimeout);
  afterAll(() => search.destroy());

  let catalogues = 0;
  const catalogue = () => {
    const number = ++catalogues;
    return {
      ...search.options,
      wallpaperIndex: search.index(`wallpapers_${number}`),
      profileIndex: search.index(`profiles_${number}`),
      assetColorsIndex: search.index(`asset-colors_${number}`),
      assetCapabilitiesIndex: search.index(`asset-capabilities_${number}`),
    };
  };
  /** Startup retries in real time, for example while another test file creates the run records. */
  const open = (options: OpenSearchGatewayOptions) =>
    TestClock.withLive(Layer.build(openSearchLayer(options))).pipe(
      Effect.map((services) => Context.get(services, BackfillStore))
    );
  const refusal = (options: OpenSearchGatewayOptions) =>
    Effect.scoped(open(options)).pipe(Effect.flip);
  const profiles = { profiles: ['profiles'] };

  backfillStoreContract(
    Effect.suspend(() => {
      const options = catalogue();
      // The first build requires only `profiles`; `extras` is registered later.
      return Effect.scoped(open({ ...options, backfills: profiles })).pipe(
        Effect.andThen(open({ ...options, backfills: { profiles: ['profiles', 'extras'] } }))
      );
    })
  );

  it.effect('does not require a new backfill for an index that already exists', () =>
    Effect.gen(function* () {
      const options = catalogue();
      expect((yield* open(options)).required).toEqual([]);
      expect((yield* open({ ...options, backfills: profiles })).required).toEqual([]);
    })
  );

  it.effect('keeps a backfill required when the deployment no longer knows it', () =>
    Effect.gen(function* () {
      const options = catalogue();
      yield* open({ ...options, backfills: profiles });
      const store = yield* open(options);
      expect(store.required).toEqual(['profiles']);
      expect((yield* store.records(['profiles'])).size).toBe(0);
    })
  );

  it.effect('requires the backfill again after the index was deleted', () =>
    Effect.gen(function* () {
      const options = { ...catalogue(), backfills: profiles };
      const first = yield* open(options);
      const run = { id: 'a', now: '2026-01-01T00:00:00.000Z' };
      yield* first.claim('profiles', { ...run, abandonedBefore: run.now });
      yield* first.report('profiles', { ...run, pages: 1, facts: 1 }, {});
      expect((yield* first.records(['profiles'])).size).toBe(1);
      const client = new Client({ node: options.url });
      yield* Effect.promise(() => client.indices.delete({ index: options.profileIndex }));
      yield* Effect.promise(() => client.close());
      const second = yield* open(options);
      expect(second.required).toEqual(['profiles']);
      expect((yield* second.records(['profiles'])).size).toBe(0);
    })
  );

  it.effect('remembers per index that the live events caught up', () =>
    Effect.gen(function* () {
      const options = catalogue();
      const first = yield* open(options);
      expect(first.caughtUp).toBe(false);
      expect((yield* open(options)).caughtUp).toBe(false);
      yield* first.markCaughtUp('2026-01-01T00:00:00.000Z');
      expect((yield* open(options)).caughtUp).toBe(true);
      const recreated = { ...options, profileIndex: catalogue().profileIndex };
      expect((yield* open(recreated)).caughtUp).toBe(false);
    })
  );

  it.effect('refuses to start on an index of another projection version', () =>
    Effect.gen(function* () {
      const first = catalogue();
      yield* open(first);
      for (const shared of [
        { wallpaperIndex: first.wallpaperIndex },
        { profileIndex: first.profileIndex },
        { assetColorsIndex: first.assetColorsIndex },
        { assetCapabilitiesIndex: first.assetCapabilitiesIndex },
      ]) {
        const error = yield* refusal({ ...catalogue(), ...shared, projectionVersion: 2 });
        expect(error).toBeInstanceOf(OpenSearchStartupError);
        expect(error.diagnostic).toMatchObject({
          code: 'IndexOfAnotherProjectionVersion',
          index: Object.values(shared)[0],
        });
      }
      const second = { ...catalogue(), projectionVersion: 2 };
      yield* open(second);
      yield* open(second);
      expect((yield* refusal({ ...second, projectionVersion: 1 })).diagnostic.code).toBe(
        'IndexOfAnotherProjectionVersion'
      );
    })
  );

  it.effect('treats an index from before versions were recorded as version 1', () =>
    Effect.gen(function* () {
      const options = { ...catalogue(), backfills: profiles };
      const client = new Client({ node: options.url });
      const { wallpaperIndex, profileIndex } = options;
      yield* open({ ...catalogue(), wallpaperIndex });
      const { body } = yield* Effect.promise(() =>
        client.indices.getMapping({ index: wallpaperIndex })
      );
      yield* Effect.promise(() => client.indices.delete({ index: wallpaperIndex }));
      const { _meta, ...mappings } = body[wallpaperIndex].mappings;
      yield* Effect.promise(() =>
        client.indices.create({
          index: wallpaperIndex,
          body: { settings: { 'index.mapping.total_fields.limit': 10100 }, mappings },
        })
      );
      yield* Effect.promise(() => client.indices.create({ index: profileIndex }));
      yield* Effect.promise(() => client.close());
      const store = yield* open(options);
      expect(store.required).toEqual([]);
      expect(store.caughtUp).toBe(true);
      const run = { id: 'a', now: '2026-01-01T00:00:00.000Z' };
      expect(yield* store.claim('profiles', { ...run, abandonedBefore: run.now })).toBe(true);
      const error = yield* refusal({
        ...catalogue(),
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
