import { Effect, Layer } from 'effect';
import { initializeOtel } from '../../src/otel-init.js';

const [endpoint] = process.argv.slice(2);
if (!endpoint) throw new Error('Missing collector endpoint');

await Effect.runPromise(
  Effect.gen(function* () {
    const status = yield* initializeOtel({
      otelServiceName: 'gateway-privacy-contract',
      otelEndpoint: endpoint,
    });
    if (status._tag !== 'Started') throw new Error('Telemetry did not start');
    // Match bootstrap ordering: no instrumented adapter loads before the SDK starts.
    const { createHttpApp } = yield* Effect.promise(() => import('../../src/http/index.js'));
    const { httpConfig, httpTestLayer } = yield* Effect.promise(
      () => import('../dsl/protocols/http-fixture.js')
    );
    const { json, withSearchEndpoint } = yield* Effect.promise(
      () => import('../dsl/protocols/controlled-search.js')
    );
    const { openSearchLayer } = yield* Effect.promise(
      () => import('../../src/adapters/opensearch/index.js')
    );
    const { CatalogueRead } = yield* Effect.promise(
      () => import('../../src/capabilities/catalogue/index.js')
    );
    const { gatewayTracingLayer } = yield* Effect.promise(() => import('../../src/runtime.js'));

    const app = yield* Effect.promise(() =>
      createHttpApp(httpConfig, httpTestLayer(), { logger: true })
    );
    const address = yield* Effect.promise(() => app.listen({ port: 0, host: '127.0.0.1' }));
    const query = (text: string, variables = {}) =>
      `/graphql?${new URLSearchParams({ query: text, variables: JSON.stringify(variables) })}`;
    for (const path of [
      query('{ profileByHandle(handle: "private-handle-marker") { profile { id } } }'),
      query('query($h: String!) { profileByHandle(handle: $h) { profile { id } } }', {
        h: { private: 'private-variable-marker' },
      }),
      query('{ profileByHandle(handle: "x") } privateSyntaxMarker'),
      '/unknown/private-handle-marker',
    ])
      yield* Effect.promise(() => fetch(`${address}${path}`).then((response) => response.text()));
    yield* Effect.promise(() => app.close());

    // OpenSearch quotes rejected values in its reasons, and client errors keep the request body.
    yield* Effect.promise(() =>
      withSearchEndpoint(
        (_request, response) =>
          json(
            response,
            { error: { type: 'parsing_exception', reason: 'private-reason-marker' } },
            400
          ),
        (options) =>
          Effect.runPromise(
            CatalogueRead.use((read) => read.profileByHandle('private-handle-marker')).pipe(
              Effect.tapError((failure) => Effect.logError('privacy.log.control', failure)),
              Effect.ignore,
              Effect.withSpan('privacy.export.control'),
              Effect.provide(openSearchLayer(options).pipe(Layer.provideMerge(gatewayTracingLayer)))
            )
          )
      )
    );
  }).pipe(Effect.scoped)
);
