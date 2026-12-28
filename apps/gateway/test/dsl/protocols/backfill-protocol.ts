import { type BackfillRead, registerBackfillRoute } from '@wallpaperdb/backfill';
import { Effect, Layer, Redacted } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import {
  assetCapabilitiesCollection,
  assetColorsCollection,
  httpBackfillSource,
  profileCollection,
  wallpaperCollection,
} from '../../../src/adapters/backfill-sources/index.js';
import { backfillSupervisorLayer } from '../../../src/adapters/backfill-supervisor/index.js';
import {
  type BackfillSource,
  BackfillSources,
  BackfillStore,
  type BackfillStore as BackfillStoreService,
  Backfills,
  backfillLayer,
  LiveProjection,
} from '../../../src/capabilities/backfill/index.js';
import {
  type ProjectionChange,
  ProjectionStore,
  type ProjectionUnavailable,
  type ProjectionWrite,
  projectionLayer,
} from '../../../src/capabilities/projection/index.js';
import { buildVersionedProfile } from '../domain/catalogue.js';
import { buildProfilePublished } from '../domain/events.js';
import type { CatalogueReadinessState } from './availability-protocol.js';
import { ControlledBackfillStore } from './controlled-backfills.js';
import { ControlledCatalogueStore } from './controlled-catalogue.js';
import { createTestHttpApp, httpConfig, noBackfills } from './http-fixture.js';

export const backfillOperator = { operator: 'operator' };
export const defaultOperatorToken = 'operator-token-of-more-than-thirty-two-characters';
export const defaultBackfillSourceToken = 'gateway-backfill-token-of-more-than-32-characters';

export function profilePagesOf(
  profiles: Map<string, number>,
  size: number
): BackfillSource['read'] {
  return (cursor) =>
    Effect.sync(() => {
      const ids = [...profiles.keys()].sort().filter((id) => cursor === undefined || id > cursor);
      const page = ids.slice(0, size);
      const next = ids.length > size ? page.at(-1) : undefined;
      return {
        changes: page.map((id) =>
          buildProfilePublished(buildVersionedProfile(id, profiles.get(id) ?? 1))
        ),
        ...(next === undefined ? {} : { next }),
      };
    });
}

export const createInProcessBackfill = Effect.fnUntraced(function* (options: {
  readonly read: BackfillSource['read'];
  readonly required?: readonly string[];
  readonly catalogue?: ControlledCatalogueStore;
  readonly store?: BackfillStoreService;
  readonly live?: LiveProjection;
  readonly beforeWrite?: (
    change: ProjectionChange
  ) => Effect.Effect<ProjectionWrite | undefined, ProjectionUnavailable>;
}) {
  const catalogue = options.catalogue ?? new ControlledCatalogueStore();
  const store = options.store ?? new ControlledBackfillStore(options.required ?? ['profiles']);
  const projectionStore: ProjectionStore = {
    apply: (change) =>
      (options.beforeWrite?.(change) ?? Effect.undefined).pipe(
        Effect.flatMap((write) => (write ? Effect.succeed(write) : catalogue.apply(change)))
      ),
  };
  const layer = backfillLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(BackfillSources, [{ name: 'profiles', read: options.read }]),
        Layer.succeed(BackfillStore, store),
        Layer.succeed(LiveProjection, options.live ?? { catchUp: () => Effect.void }),
        projectionLayer.pipe(Layer.provide(Layer.succeed(ProjectionStore, projectionStore)))
      )
    )
  );
  const services = yield* Layer.build(layer);
  const backfills = yield* Backfills.pipe(Effect.provide(services));
  const status = backfills.status(backfillOperator).pipe(Effect.map(([entry]) => entry));
  return {
    backfills,
    catalogue,
    services,
    status,
    startSupervisor: () =>
      Layer.build(backfillSupervisorLayer.pipe(Layer.provide(Layer.succeedContext(services)))),
    expectCatalogueState: (expected: CatalogueReadinessState) =>
      Effect.map(backfills.catalogue(), (actual) => {
        expect(actual).toBe(expected);
      }),
    expectBackfillCompleted: (
      expected: {
        readonly pages?: number;
        readonly facts?: number;
        readonly required?: boolean;
      } = {}
    ) =>
      Effect.map(status, (actual) => {
        const { required, ...run } = expected;
        if (required !== undefined) {
          expect(actual).toMatchObject({ required, run: { state: 'completed', ...run } });
        } else {
          expect(actual.run).toMatchObject({ state: 'completed', ...run });
        }
      }),
    expectBackfillFailed: (
      failure?: string,
      expected: { readonly pages?: number; readonly facts?: number } = {}
    ) =>
      Effect.map(status, (actual) => {
        expect(actual.run).toMatchObject({
          state: 'failed',
          ...(failure !== undefined ? { failure } : {}),
          ...expected,
        });
      }),
    expectStartOutcome: (
      source: string,
      expected: 'Started' | 'AlreadyRunning' | 'UnknownSource'
    ) =>
      Effect.map(backfills.start(backfillOperator, source), (outcome) => {
        expect(outcome).toEqual({ _tag: expected });
      }),
    expectProfileVersion: (id: string, version: number) =>
      Effect.map(catalogue.profile(id), (found) => {
        expect(found?.version, id).toBe(version);
      }),
    expectProfileAbsent: (id: string) =>
      Effect.map(catalogue.profile(id), (found) => {
        expect(found, id).toBeNull();
      }),
  };
});

export async function callBackfillHttp(
  request: { method: 'GET' | 'POST'; url: string; headers?: Record<string, string> },
  backfills: Partial<typeof noBackfills> = {},
  configuration: Parameters<typeof createTestHttpApp>[0] = {
    ...httpConfig,
    projectionVersion: 2,
    operatorToken: Redacted.make(defaultOperatorToken),
  }
) {
  const app = await createTestHttpApp(configuration, {
    backfills: { ...noBackfills, ...backfills },
  });
  try {
    return await app.inject({
      headers: { authorization: `Bearer ${defaultOperatorToken}` },
      ...request,
    });
  } finally {
    await app.close();
  }
}

export function readBackfillPage({ read }: BackfillSource, cursor?: string) {
  return Effect.runPromise(read(cursor));
}

/** Why the first page cannot be read. Rejects if it can. */
export function backfillReadFailure({ read }: BackfillSource) {
  return Effect.runPromise(read(undefined).pipe(Effect.flip));
}

export class BackfillOwnerServerProtocol {
  private readonly owners: FastifyInstance[] = [];

  async serve(configure: (owner: FastifyInstance) => void): Promise<string> {
    const owner = Fastify();
    this.owners.push(owner);
    configure(owner);
    return owner.listen({ port: 0, host: '127.0.0.1' });
  }

  serveProfiles(read: BackfillRead, token = defaultBackfillSourceToken): Promise<string> {
    return this.serve((owner) =>
      registerBackfillRoute(owner, { collection: 'profiles', token, read })
    );
  }

  createProfileSource(origin: string, presented: string | undefined = defaultBackfillSourceToken) {
    return httpBackfillSource(
      {
        collection: 'profiles',
        origin,
        toChange: ({ id, revision, snapshot }) =>
          snapshot === 'broken'
            ? undefined
            : buildProfilePublished(buildVersionedProfile(id, Number(revision))),
      },
      presented
    );
  }

  readFailure(origin: string, presented?: string) {
    return backfillReadFailure(this.createProfileSource(origin, presented));
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.owners.splice(0).map((owner) => owner.close()));
  }
}

export const backfillCollections = {
  assetCapabilities: () => assetCapabilitiesCollection('http://asset.example.test'),
  assetColors: () => assetColorsCollection('http://color-extractor.example.test'),
  profiles: () => profileCollection('http://user.example.test'),
  wallpapers: () => wallpaperCollection('http://wallpaper.example.test'),
};
