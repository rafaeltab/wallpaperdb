import { Layer, ManagedRuntime } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import mercurius from 'mercurius';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import { type AssetUrls, createGraphql } from '../../../src/graphql/index.js';
import { HttpExecution, httpExecutionLayer } from '../../../src/runtime.js';
import { httpTestLayer } from '../protocols/http-fixture.js';
import { GraphqlCatalogueQueries } from './graphql-queries.js';
import {
  createInProcessCatalogueDriver,
  type InProcessCatalogueDriver,
} from './in-process-catalogue-driver.js';
import type { CatalogueDomainDriver } from './types.js';

/** Writes reach the catalogue in process; reads cross the GraphQL schema. */
export class GraphqlCatalogueDriver
  extends GraphqlCatalogueQueries
  implements CatalogueDomainDriver
{
  readonly kind = 'graphql' as const;

  constructor(
    readonly app: FastifyInstance,
    readonly backing: InProcessCatalogueDriver
  ) {
    super(async (query, variables) => {
      const response = await app.inject({
        method: 'POST',
        url: '/graphql',
        payload: variables ? { query, variables } : { query },
      });
      return { status: response.statusCode, body: response.json() };
    });
  }

  record(change: ProjectionChange) {
    return this.backing.record(change);
  }

  sweepTombstones() {
    return this.backing.sweepTombstones();
  }

  close(): Promise<void> {
    return this.app.close();
  }
}

export async function createGraphqlCatalogueDriver(
  asset: Partial<AssetUrls> = {}
): Promise<GraphqlCatalogueDriver> {
  const backing = await createInProcessCatalogueDriver();
  const app = Fastify();
  const runtime = ManagedRuntime.make(
    httpExecutionLayer.pipe(
      Layer.provide(httpTestLayer(undefined, { catalogue: backing.catalogue }))
    )
  );
  app.addHook('onClose', () => runtime.dispose());
  try {
    const execution = await runtime.runPromise(HttpExecution);
    const graphql = createGraphql(execution, {
      assetServiceUrl: 'http://asset:3000/',
      assetPublicPath: '/asset',
      ...asset,
    });
    await app.register(mercurius, { ...graphql });
    await app.ready();
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
  return new GraphqlCatalogueDriver(app, backing);
}
