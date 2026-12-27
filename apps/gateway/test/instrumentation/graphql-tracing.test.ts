import { trace } from '@opentelemetry/api';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Catalogue, CatalogueUnavailable } from '../../src/capabilities/catalogue/index.js';
import { initializeOtel } from '../../src/otel-init.js';
import { DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import {
  type ExportedOtlpSpan,
  type OtlpCollectorProtocol,
  startOtlpCollector,
} from '../dsl/protocols/otel-protocol.js';
import { serviceCompositionTests } from '../tags.js';

const serverKind = 2;
const errorStatus = 2;

let collector: OtlpCollectorProtocol;
let telemetry: ManagedRuntime.ManagedRuntime<never, never>;
let app: FastifyInstance;
let address: string;

beforeAll(async () => {
  // Must not load Fastify/Mercurius (via dsl/index.js) before initializeOtel registers hooks.
  collector = await startOtlpCollector({ parseTraces: true });
  vi.stubEnv('OTEL_BSP_SCHEDULE_DELAY', '50');
  telemetry = ManagedRuntime.make(
    Layer.effectDiscard(
      initializeOtel({
        otelServiceName: 'gateway-contract',
        otelEndpoint: collector.endpoint,
      })
    )
  );
  await telemetry.runPromise(Effect.void);
  // Match bootstrap ordering: instrumented libraries load after the SDK starts.
  const { createTestHttpApp, EmptyCatalogue, httpConfig } = await import(
    '../dsl/protocols/http-fixture.js'
  );
  const empty = new EmptyCatalogue();
  const catalogue: Catalogue = {
    search: ({ first = 0 }) =>
      empty.search().pipe(
        Effect.map(({ _tag, value }) => ({
          _tag,
          value: { ...value, wallpapers: Array.from({ length: first }, (_, i) => wallpaper(i)) },
        }))
      ),
    profiles: () => Effect.fail(new CatalogueUnavailable({ cause: 'controlled outage' })),
    searchProfiles: () => empty.searchProfiles(),
    wallpaper: () => empty.wallpaper(),
    profile: () => empty.profile(),
    profileByHandle: () => empty.profileByHandle(),
  };
  app = await createTestHttpApp(httpConfig, { catalogue });
  address = await app.listen({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  await app.close();
  await telemetry.dispose();
  vi.unstubAllEnvs();
  await collector.close();
});

function wallpaper(index: number) {
  return {
    wallpaperId: `wlpr_${index}`,
    profileId: `profile_${index}`,
    uploadedAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
    asset: {
      id: `asset_${index}`,
      capabilities: (['avif', 'webp', 'jpg', 'png'] as const).map((format) => ({
        kind: 'qualified' as const,
        format,
        motion: 'static' as const,
        range: 'sdr' as const,
        gamut: 'srgb' as const,
        depth: { kind: 'single' as const, bits: 8 },
        alpha: 'opaque' as const,
        coverage: [{ width: 3840, height: 2160, limits: null }],
      })),
    },
  };
}

const gallery = (first: number) => `query Gallery {
  searchWallpapers(first: ${first}) {
    edges { node { wallpaperId profileId uploadedAt updatedAt
      asset { id url capabilities { kind format motion range gamut alpha coverage { width height } } } } }
    pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
  }
}`;

/** Sends one query inside a visitor's trace and returns the server span and everything below it. */
async function requestTrace(query: string): Promise<ExportedOtlpSpan[]> {
  const traceId = await trace.getTracer('visitor').startActiveSpan('visitor', async (visitor) => {
    const response = await fetch(`${address}/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    await response.text();
    visitor.end();
    return visitor.spanContext().traceId;
  });
  // The server span ends last, so everything below it was exported before it.
  const server = await vi.waitFor(() => {
    const span = collector.exportedSpans.find(
      (candidate) => candidate.traceId === traceId && candidate.kind === serverKind
    );
    if (!span) throw new Error('The HTTP server span never reached the collector');
    return span;
  });
  const below = (parent: ExportedOtlpSpan): ExportedOtlpSpan[] =>
    collector.exportedSpans
      .filter((span) => span.traceId === traceId && span.parentSpanId === parent.spanId)
      .flatMap((span) => [span, ...below(span)]);
  return [server, ...below(server)];
}

const names = (spans: ExportedOtlpSpan[]) => spans.map((span) => span.name).sort();

function operation(spans: ExportedOtlpSpan[]) {
  const span = spans.find((candidate) => candidate.name === 'query Gallery');
  if (!span) throw new Error('The GraphQL operation span is missing');
  return {
    status: span.status.code,
    exceptions: (span.events ?? [])
      .filter((event) => event.name === 'exception')
      .map(
        ({ attributes }) =>
          attributes.find(({ key }) => key === 'exception.type')?.value.stringValue
      ),
  };
}

describe('Gateway GraphQL tracing', serviceCompositionTests, () => {
  it('delivers a whole trace whose size does not depend on the gallery page', async () => {
    const page = names(await requestTrace(gallery(20)));
    expect(page).toEqual(
      expect.arrayContaining([
        'POST',
        'graphql.parse',
        'graphql.validate',
        'query Gallery',
        'graphql.searchWallpapers',
      ])
    );
    expect(page).toEqual(names(await requestTrace(gallery(1))));
  });

  it('marks the operation as failed when only a resolver rejects the request', async () => {
    const spans = await requestTrace(
      'query Gallery { getWallpaper(wallpaperId: "unprefixed") { wallpaperId } }'
    );
    expect(operation(spans)).toEqual({
      status: errorStatus,
      exceptions: ['GraphQLError'],
    });
  });

  it('records a failure shared by every wallpaper on the page once', async () => {
    const spans = await requestTrace(
      'query Gallery { searchWallpapers(first: 20) { edges { node { profile { id } } } } }'
    );
    expect(operation(spans)).toEqual({
      status: errorStatus,
      exceptions: ['GraphQLError'],
    });
  });
});
