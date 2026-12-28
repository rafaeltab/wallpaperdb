import { Effect, Layer, ManagedRuntime } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Admission } from '../../../src/capabilities/admission/index.js';
import { Availability } from '../../../src/capabilities/availability/index.js';
import { Backfills } from '../../../src/capabilities/backfill/index.js';
import { Catalogue, type Profile } from '../../../src/capabilities/catalogue/index.js';
import { createHttpApp, type HttpConfig } from '../../../src/http/index.js';
import { HttpExecution, httpExecutionLayer } from '../../../src/runtime.js';
import {
  createTestHttpApp,
  EmptyCatalogue,
  type HttpTestServices,
  httpConfig,
  httpTestLayer,
  noBackfills,
} from './http-fixture.js';

export class ObservedCatalogue extends EmptyCatalogue {
  calls: string[] = [];

  override search() {
    this.calls.push('search');
    return super.search();
  }

  override searchProfiles() {
    this.calls.push('searchProfiles');
    return super.searchProfiles();
  }

  override profileByHandle() {
    this.calls.push('profileByHandle');
    return super.profileByHandle();
  }

  override profile() {
    this.calls.push('profile');
    return super.profile();
  }

  resetCalls() {
    this.calls.length = 0;
  }
}

export function createControlledProfileCatalogue(
  read: Effect.Effect<Profile | null>,
  onSearch = () => {}
): Catalogue {
  const empty = new EmptyCatalogue();
  return Catalogue.of({
    wallpaper: () => empty.wallpaper(),
    profile: () => read,
    profileByHandle: () => empty.profileByHandle(),
    profiles: (ids) => empty.profiles(ids),
    search: () => Effect.sync(onSearch).pipe(Effect.andThen(empty.search())),
    searchProfiles: () => empty.searchProfiles(),
  });
}

const activeApps: FastifyInstance[] = [];

export async function closeHttpApps(): Promise<void> {
  await Promise.all(activeApps.splice(0).map((app) => app.close()));
}

export class HttpSecurityProtocol {
  constructor(
    readonly app: FastifyInstance,
    readonly catalogue?: ObservedCatalogue
  ) {}

  query(
    query: string,
    options: {
      variables?: Record<string, unknown>;
      operationName?: string;
      headers?: Record<string, string>;
      remoteAddress?: string;
      url?: string;
    } = {}
  ) {
    return this.app.inject({
      method: 'POST',
      url: options.url ?? '/graphql',
      headers: options.headers,
      remoteAddress: options.remoteAddress,
      payload: {
        query,
        ...(options.variables !== undefined ? { variables: options.variables } : {}),
        ...(options.operationName !== undefined ? { operationName: options.operationName } : {}),
      },
    });
  }

  searchWallpapers(options: { first?: number; remoteAddress?: string } = {}) {
    return this.query(
      'query ($first: Int) { searchWallpapers(first: $first) { edges { node { wallpaperId } } } }',
      {
        variables: options.first !== undefined ? { first: options.first } : {},
        remoteAddress: options.remoteAddress,
      }
    );
  }

  getGraphql(params: Record<string, string>) {
    return this.app.inject({
      url: `/graphql?${new URLSearchParams(params)}`,
    });
  }

  sendRawPost(
    payload: string | object,
    options: { url?: string; headers?: Record<string, string> } = {}
  ) {
    return this.app.inject({
      method: 'POST',
      url: options.url ?? '/graphql',
      headers: options.headers,
      payload,
    });
  }

  get(url: string, headers?: Record<string, string>) {
    return this.app.inject({ url, headers });
  }
}

export async function createHttpSecurityProtocol(
  overrides: Partial<HttpConfig> = {},
  ports: Partial<HttpTestServices> = {}
): Promise<HttpSecurityProtocol> {
  const config = { ...httpConfig, ...overrides };
  const observed = ports.catalogue instanceof ObservedCatalogue ? ports.catalogue : undefined;
  const app = await createTestHttpApp(config, ports);
  activeApps.push(app);
  return new HttpSecurityProtocol(app, observed);
}

export class LiveHttpServerProtocol {
  constructor(
    readonly app: FastifyInstance,
    readonly address: string
  ) {}

  postGraphql(query: string, signal?: AbortSignal, variables?: Record<string, unknown>) {
    return fetch(`${this.address}/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(variables ? { query, variables } : { query }),
      signal,
    });
  }

  getProfileWithWallpapers(profileId: string, signal?: AbortSignal) {
    return this.postGraphql(
      'query ($id: ID!) { profile(id: $id) { id wallpapers { edges { node { wallpaperId } } } } }',
      signal,
      { id: profileId }
    );
  }

  get(path: string) {
    return fetch(`${this.address}${path}`);
  }

  close() {
    return this.app.close();
  }
}

export async function startLiveHttpServer(
  catalogue: Catalogue,
  options: { shutdownTimeoutMs?: number; config?: Partial<HttpConfig> } = {}
): Promise<LiveHttpServerProtocol> {
  const config = { ...httpConfig, ...options.config };
  const app = await createHttpApp(config, httpTestLayer(config, { catalogue }), {
    shutdownTimeoutMs: options.shutdownTimeoutMs ?? 1000,
  });
  activeApps.push(app);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  return new LiveHttpServerProtocol(app, address);
}

export function createMinimalHttpServicesLayer() {
  return Layer.mergeAll(
    Layer.succeed(Catalogue, new EmptyCatalogue()),
    Layer.succeed(Backfills, noBackfills),
    Layer.succeed(Admission, {
      admit: () => Effect.succeed({ _tag: 'Allowed', remaining: 1, reset: 1 }),
    }),
    Layer.succeed(Availability, {
      health: () => Effect.die('unused'),
      ready: () => Effect.die('unused'),
    })
  );
}

export async function createHttpExecutionRuntime(
  servicesLayer: Layer.Layer<Catalogue | Backfills | Admission | Availability> = httpTestLayer()
) {
  const runtime = ManagedRuntime.make(httpExecutionLayer.pipe(Layer.provide(servicesLayer)));
  const execution = await runtime.runPromise(HttpExecution);
  return {
    execution,
    dispose: () => runtime.dispose(),
  };
}
