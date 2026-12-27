import type { IncomingMessage, ServerResponse } from 'node:http';
import { Context, Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { openSearchLayer } from '../src/adapters/opensearch/index.js';
import { BackfillStore } from '../src/capabilities/backfill/index.js';
import { gatewayDsl } from './dsl/index.js';
import { drivenAdapterIntegrationTests } from './tags.js';

const mapping = {
  ...gatewayDsl.openSearch.wallpaperMapping(),
  _meta: { wallpaperdb: { id: 'build', projectionVersion: 1, requiredBackfills: [] } },
};

describe('Backfill records of an existing index', drivenAdapterIntegrationTests, () => {
  const caughtUp = { docs: [{ _id: 'build:caught-up', found: true }] };
  const unreadable = {
    docs: [{ _id: 'build:caught-up', error: { type: 'no_shard_available_action_exception' } }],
  };

  /** Serves a deployment that restarts on an index that caught up before. */
  const withStore = <T>(
    handle: (request: IncomingMessage, response: ServerResponse) => void,
    use: (store: BackfillStore) => Effect.Effect<T, unknown>
  ) =>
    gatewayDsl.openSearch.withControlledEndpoint(
      (request, response) => {
        if (request.method === 'HEAD') response.writeHead(200).end();
        else if (request.method === 'PUT' && request.url === '/gateway_backfills') {
          gatewayDsl.openSearch.json(
            response,
            { error: { type: 'cluster_block_exception' }, status: 403 },
            403
          );
        } else {
          handle(request, response);
        }
      },
      (options) =>
        Effect.runPromise(
          Effect.scoped(
            Layer.build(openSearchLayer(options)).pipe(
              Effect.flatMap((services) => use(Context.get(services, BackfillStore)))
            )
          )
        ),
      mapping
    );

  /** Serves a deployment without run records, whose creation OpenSearch answers with an error. */
  const withoutRecords = (error: string, status: number) =>
    gatewayDsl.openSearch.withControlledEndpoint(
      (request, response) => {
        if (request.method === 'HEAD') response.writeHead(404).end();
        else if (request.method === 'PUT') {
          gatewayDsl.openSearch.json(response, { error: { type: error }, status }, status);
        } else {
          gatewayDsl.openSearch.json(response, caughtUp);
        }
      },
      (options) =>
        Effect.runPromise(
          Effect.scoped(Layer.build(openSearchLayer(options))).pipe(
            Effect.map((services) => Context.get(services, BackfillStore).caughtUp),
            Effect.result
          )
        ),
      mapping
    );

  it('opens while OpenSearch refuses new indices', async () => {
    const opened = await withStore(
      (_request, response) => gatewayDsl.openSearch.json(response, caughtUp),
      (store) => Effect.succeed(store.caughtUp)
    );
    expect(opened).toBe(true);
  });

  it('opens when another replica creates the records first', async () => {
    const opened = await withoutRecords('resource_already_exists_exception', 400);
    expect(opened).toMatchObject({ _tag: 'Success', success: true });
  });

  it('does not start when the records cannot be created', async () => {
    const opened = await withoutRecords('cluster_block_exception', 403);
    expect(opened).toMatchObject({
      _tag: 'Failure',
      failure: { diagnostic: { operation: 'create-index', statusCode: 403 } },
    });
  });

  it('waits a moment for records that cannot be read yet', async () => {
    let reads = 0;
    const opened = await withStore(
      (_request, response) =>
        gatewayDsl.openSearch.json(response, ++reads < 3 ? unreadable : caughtUp),
      (store) => Effect.succeed(store.caughtUp)
    );
    expect(opened).toBe(true);
  });

  it('opens as not caught up when the records stay unreadable', async () => {
    const opened = await withStore(
      (_request, response) => gatewayDsl.openSearch.json(response, unreadable),
      (store) => Effect.succeed(store.caughtUp)
    );
    expect(opened).toBe(false);
  });

  it('ends a run whose record is gone', async () => {
    const current = await withStore(
      (request, response) =>
        request.url?.includes('_update')
          ? gatewayDsl.openSearch.json(
              response,
              { error: { type: 'document_missing_exception' }, status: 404 },
              404
            )
          : gatewayDsl.openSearch.json(response, caughtUp),
      (store) =>
        store.report('profiles', { id: 'a', now: '2026-01-01T00:00:00.000Z', pages: 1, facts: 1 })
    );
    expect(current).toBe(false);
  });
});
