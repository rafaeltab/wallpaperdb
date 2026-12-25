import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { trace } from '@opentelemetry/api';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Catalogue, CatalogueUnavailable } from '../../src/capabilities/catalogue/index.js';
import { initializeOtel } from '../../src/otel-init.js';
import { serviceCompositionTests } from '../helpers/tags.js';

interface ExportedSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly status: { readonly code?: number };
  readonly events?: ReadonlyArray<{
    readonly name: string;
    readonly attributes: ReadonlyArray<{ key: string; value: { stringValue?: string } }>;
  }>;
}
interface TraceExport {
  readonly resourceSpans: ReadonlyArray<{
    readonly scopeSpans: ReadonlyArray<{ readonly spans: readonly ExportedSpan[] }>;
  }>;
}
const serverKind = 2;
const errorStatus = 2;

const exported: ExportedSpan[] = [];
const collector = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    if (request.url === '/v1/traces') {
      const body: TraceExport = JSON.parse(Buffer.concat(chunks).toString());
      for (const resource of body.resourceSpans)
        for (const scope of resource.scopeSpans) exported.push(...scope.spans);
    }
    response.writeHead(200);
    response.end();
  });
});
let telemetry: ManagedRuntime.ManagedRuntime<never, never>;
let app: FastifyInstance;
let address: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  const { port } = collector.address() as AddressInfo;
  vi.stubEnv('OTEL_BSP_SCHEDULE_DELAY', '50');
  telemetry = ManagedRuntime.make(
    Layer.effectDiscard(
      initializeOtel({
        otelServiceName: 'gateway-contract',
        otelEndpoint: `http://127.0.0.1:${port}`,
      })
    )
  );
  await telemetry.runPromise(Effect.void);
  // Match bootstrap ordering: instrumented libraries load after the SDK starts.
  const { createTestHttpApp, EmptyCatalogue, httpConfig } = await import(
    '../helpers/http-fixture.js'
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
  await new Promise((resolve) => collector.close(resolve));
});

function wallpaper(index: number) {
  const timestamp = '2026-01-01T00:00:00.000Z';
  return {
    wallpaperId: `wlpr_${index}`,
    profileId: `profile_${index}`,
    uploadedAt: timestamp,
    updatedAt: timestamp,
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
async function requestTrace(query: string): Promise<ExportedSpan[]> {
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
    const span = exported.find((span) => span.traceId === traceId && span.kind === serverKind);
    if (!span) throw new Error('The HTTP server span never reached the collector');
    return span;
  });
  const below = (parent: ExportedSpan): ExportedSpan[] =>
    exported
      .filter((span) => span.traceId === traceId && span.parentSpanId === parent.spanId)
      .flatMap((span) => [span, ...below(span)]);
  return [server, ...below(server)];
}
const names = (spans: ExportedSpan[]) => spans.map((span) => span.name).sort();
function operation(spans: ExportedSpan[]) {
  const span = spans.find((span) => span.name === 'query Gallery');
  if (!span) throw new Error('The GraphQL operation span is missing');
  const exceptions = (span.events ?? []).filter((event) => event.name === 'exception');
  return {
    status: span.status.code,
    messages: exceptions.map(
      ({ attributes }) =>
        attributes.find(({ key }) => key === 'exception.message')?.value.stringValue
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
      messages: ['wallpaperId must start with "wlpr_"'],
    });
  });

  it('records a failure shared by every wallpaper on the page once', async () => {
    const spans = await requestTrace(
      'query Gallery { searchWallpapers(first: 20) { edges { node { profile { id } } } } }'
    );
    expect(operation(spans)).toEqual({
      status: errorStatus,
      messages: ['The catalogue is temporarily unavailable'],
    });
  });
});
