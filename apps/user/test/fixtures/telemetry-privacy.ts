import { Effect, Layer } from 'effect';
import { initializeOtel } from '../../src/otel-init.js';

const [mode, endpoint] = process.argv.slice(2);
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!endpoint) throw new Error('Missing collector endpoint');

await Effect.runPromise(
  Effect.gen(function* () {
    const status = yield* initializeOtel({
      otelServiceName: 'user-privacy-contract',
      otelEndpoint: endpoint,
    });
    if (status._tag !== 'Started') throw new Error('Telemetry did not start');
    // Match bootstrap ordering: no instrumented adapter loads before the SDK starts.
    const { tracingLayer } = yield* Effect.promise(() => import('../../src/runtime.js'));
    if (mode === 'source') {
      const { pictureSourceLayer } = yield* Effect.promise(
        () => import('../../src/adapters/picture-imports/index.js')
      );
      const { PictureSource } = yield* Effect.promise(
        () => import('../../src/capabilities/picture-imports/index.js')
      );
      yield* PictureSource.use((source) =>
        source.download(
          'https://localhost/private-source-path-marker?token=private-source-query-marker'
        )
      ).pipe(
        Effect.ignore,
        Effect.withSpan('privacy.export.control'),
        Effect.provide(
          pictureSourceLayer({ allowedHosts: ['localhost'], maxBytes: 1024, timeoutMs: 200 }).pipe(
            Layer.provideMerge(tracingLayer)
          )
        )
      );
    } else if (mode === 'database' && databaseUrl) {
      const { databaseLayer } = yield* Effect.promise(
        () => import('../../src/adapters/database/index.js')
      );
      const { profileStoreLayer } = yield* Effect.promise(
        () => import('../../src/adapters/profiles/index.js')
      );
      const { ProfileStore } = yield* Effect.promise(
        () => import('../../src/capabilities/profile/index.js')
      );
      const result = yield* ProfileStore.use((store) =>
        store.create({
          profileId: 'privacy-owner',
          displayName: 'Owner',
          handle: 'privacy-owner',
          imageUrl: 'https://img.clerk.com/picture?token=private-database-source-marker',
          now: new Date(),
        })
      ).pipe(
        Effect.match({ onSuccess: () => 'success', onFailure: () => 'unavailable' }),
        Effect.withSpan('privacy.export.control'),
        Effect.provide(
          profileStoreLayer({
            profileHandleMinLength: 1,
            profileHandleMaxLength: 30,
            profileDisplayNameMaxLength: 80,
            profileBiographyMaxLength: 5000,
            profileRetainedAliasLimit: 3,
            profileEvidenceRetentionDays: 30,
            profilePictureMaxBytes: 5242880,
            profilePictureMaxPixels: 16000000,
            profilePictureMaxDecodedBytes: 67108864,
          }).pipe(Layer.provide(databaseLayer({ databaseUrl })), Layer.provideMerge(tracingLayer))
        )
      );
      if (result !== 'unavailable') throw new Error('Database trigger did not reject the write');
    } else if (mode === 'request') {
      const { createHttpApp } = yield* Effect.promise(() => import('../../src/http/index.js'));
      const { auth, services } = yield* Effect.promise(() => import('../http-fixture.js'));
      const app = yield* Effect.promise(() =>
        createHttpApp(
          { nodeEnv: 'test', port: 0 },
          services(() =>
            Effect.die(
              Object.assign(new Error('Profile private-biography-marker is invalid'), {
                displayName: 'private-display-name-marker',
              })
            )
          ).pipe(Layer.provideMerge(tracingLayer)),
          { logger: true }
        )
      );
      // A real listener is needed: injected requests bypass the HTTP instrumentation.
      const address = yield* Effect.promise(() => app.listen({ port: 0, host: '127.0.0.1' }));
      for (const [method, path] of [
        ['DELETE', '/profile/me/aliases/private-handle-marker?token=private-query-marker'],
        ['GET', '/unknown/private-handle-marker?token=private-query-marker'],
        ['POST', '/profile/me/ensure'],
      ])
        yield* Effect.promise(() =>
          fetch(`${address}${path}`, { method, headers: auth }).then((response) => response.text())
        );
      yield* Effect.promise(() => app.close());
      yield* Effect.void.pipe(
        Effect.withSpan('privacy.export.control'),
        Effect.provide(tracingLayer)
      );
    } else throw new Error('Unknown privacy contract');
  }).pipe(Effect.scoped)
);
