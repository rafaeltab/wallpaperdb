import { randomUUID } from 'node:crypto';
import { Client } from '@opensearch-project/opensearch';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { inject } from 'vitest';
import {
  OpenSearchGateway,
  type OpenSearchGatewayOptions,
  openSearchLayer,
} from '../src/adapters/opensearch/index.js';
import {
  ProjectCatalogue,
  type ProjectionChange,
  projectionLayer,
} from '../src/capabilities/projection/index.js';
import {
  TombstoneRetention,
  tombstoneRetentionLayer,
} from '../src/capabilities/tombstones/index.js';
import { SearchAdapterClient } from './dsl/protocols/search-client.js';

declare module 'vitest' {
  export interface ProvidedContext {
    gatewaySearchServer: string;
  }
}

interface SearchConnection {
  url: string;
  username: string;
  password: string;
}

/**
 * Hook budget for suites that connect first, because the first connection in a run
 * pulls and starts the server. Connecting gives up shortly before the hook does.
 */
export const searchSetupTimeout = 600_000;
const connectDeadline = searchSetupTimeout - 10_000;

let connecting: Promise<SearchConnection> | undefined;
let connected: SearchConnection | undefined;

/** Polls the invocation's shared server until it is ready; the first request starts it. */
async function request(): Promise<SearchConnection> {
  const deadline = Date.now() + connectDeadline;
  for (;;) {
    if (Date.now() > deadline)
      throw new Error(`OpenSearch server was not ready within ${connectDeadline} ms`);
    const response = await fetch(inject('gatewaySearchServer'));
    const body = await response.text();
    if (response.status === 202) continue;
    if (!response.ok) throw new Error(`OpenSearch server unavailable: ${body}`);
    return JSON.parse(body) as SearchConnection;
  }
}

function connect() {
  connecting ??= request().then((connection) => {
    connected = connection;
    return connection;
  });
  connecting.catch(() => {
    connecting = undefined;
  });
  return connecting;
}

/** Where one fixture's documents live. */
export interface SearchIndices {
  connect(): Promise<void>;
  readonly options: { readonly url: string } & Required<
    Pick<
      OpenSearchGatewayOptions,
      'wallpaperIndex' | 'profileIndex' | 'assetColorsIndex' | 'assetCapabilitiesIndex'
    >
  >;
  index(name: string): string;
  destroy(): Promise<void>;
}

/**
 * Unique persistence per fixture, including concurrent fixtures within one test file.
 * Await `connect()` from a hook or test before reading `options`.
 */
export function createSearchFixture() {
  const prefix = `gateway_${randomUUID()}_`;
  const index = (name: string) => `${prefix}${name}`;
  const connection = () => {
    if (!connected) throw new Error('Await connect() before using the search fixture.');
    return connected;
  };
  return {
    async connect() {
      await connect();
    },
    get options() {
      return {
        ...connection(),
        wallpaperIndex: index('wallpapers'),
        profileIndex: index('profiles'),
        assetColorsIndex: index('asset_colors'),
        assetCapabilitiesIndex: index('asset_capabilities'),
      };
    },
    /** The same connection and indices, as configuration of a Gateway process. */
    get environment() {
      return {
        OPENSEARCH_URL: this.options.url,
        OPENSEARCH_USERNAME: this.options.username,
        OPENSEARCH_PASSWORD: this.options.password,
        OPENSEARCH_INDEX: this.options.wallpaperIndex,
        OPENSEARCH_PROFILE_INDEX: this.options.profileIndex,
        OPENSEARCH_ASSET_COLORS_INDEX: this.options.assetColorsIndex,
        OPENSEARCH_ASSET_CAPABILITIES_INDEX: this.options.assetCapabilitiesIndex,
      };
    },
    index,
    async destroy() {
      if (!connected) return;
      const client = new Client({ node: connected.url });
      try {
        await client.indices.delete({
          index: `${prefix}*`,
          expand_wildcards: 'all',
          ignore_unavailable: true,
          allow_no_indices: true,
        });
      } finally {
        await client.close();
      }
    },
  };
}

export async function acquireSearchFixture(options: OpenSearchGatewayOptions) {
  const runtime = ManagedRuntime.make(
    Layer.merge(projectionLayer, tombstoneRetentionLayer).pipe(
      Layer.provideMerge(openSearchLayer(options))
    )
  );
  try {
    const adapter = await runtime.runPromise(OpenSearchGateway);
    const project = await runtime.runPromise(ProjectCatalogue);
    const retention = await runtime.runPromise(TombstoneRetention);
    return {
      adapter,
      client: new SearchAdapterClient(adapter),
      project,
      record: (change: ProjectionChange) => Effect.runPromise(project.record(change)),
      retention,
      dispose: () => runtime.dispose(),
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
