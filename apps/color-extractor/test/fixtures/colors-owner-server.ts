import { once } from 'node:events';
import { Effect, Layer, ManagedRuntime } from 'effect';
import Fastify from 'fastify';
import { natsEventsLayer } from '../../src/adapters/events/index.js';
import { measurementRecordsLayer } from '../../src/adapters/measurements/index.js';
import {
  AnalysisInputs,
  analysisLayer,
  AnalyzeSource,
  measuredAssetsLayer,
  SourceMeasurements,
} from '../../src/capabilities/analysis/index.js';
import { Availability } from '../../src/capabilities/availability/index.js';
import { createHttpApp } from '../../src/http/index.js';
import { migrateMeasurements } from './database.js';
import { measuredImage } from './measurements.js';

// Runs Color Extractor's analysis, PostgreSQL, events and HTTP application for another application's
// tests. The fixture plays Asset, whose bytes name a prototype image that was measured before.
const databaseUrl = process.env.COLORS_OWNER_DATABASE_URL;
const natsUrl = process.env.COLORS_OWNER_NATS_URL;
const token = process.env.COLORS_OWNER_BACKFILL_TOKEN;
if (!databaseUrl || !natsUrl || !token) throw new Error('Missing colors owner fixture settings');
await migrateMeasurements(databaseUrl);

const images = new Map<string, string>();
const inputs = Layer.succeed(AnalysisInputs, {
  read: ({ sourceId }) =>
    Effect.succeed({
      state: 'available',
      bytes: new TextEncoder().encode(images.get(sourceId)),
    }),
  state: () => Effect.succeed('available'),
});
const measurements = Layer.succeed(SourceMeasurements, {
  measure: (bytes) => Effect.sync(() => measuredImage(new TextDecoder().decode(bytes))),
});
const records = measurementRecordsLayer({ databaseUrl });
const runtime = ManagedRuntime.make(
  analysisLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        inputs,
        measurements,
        records,
        natsEventsLayer({ url: natsUrl, stream: 'WALLPAPER', serviceName: 'colors-owner-fixture' })
      )
    )
  )
);
const service = await createHttpApp(
  { nodeEnv: 'test', port: 0, gatewayBackfillServiceToken: token },
  Layer.merge(
    measuredAssetsLayer.pipe(Layer.provide(records)),
    Layer.succeed(Availability, {
      health: () => Effect.die('Unexpected health check'),
      ready: () => Effect.die('Unexpected readiness check'),
    })
  )
);
const app = Fastify();
try {
  // The service adds no routes once it is created, so the commands of the test live in front of it.
  app.post('/internal/*', async (request, reply) => {
    const { authorization = '' } = request.headers;
    const answer = await service.inject({
      method: 'POST',
      url: request.url,
      headers: { authorization, 'content-type': 'application/json' },
      payload: JSON.stringify(request.body),
    });
    return reply.code(answer.statusCode).type('application/json').send(answer.body);
  });
  app.post<{ Body: { assetId: string; sourceId: string; image: string }[] }>(
    '/test/measure',
    async ({ body }) => {
      for (const { assetId, sourceId, image } of body) {
        images.set(sourceId, image);
        const id = `analysis-${sourceId}`;
        await runtime.runPromise(
          AnalyzeSource.use((analysis) =>
            analysis.analyze({
              analysisInputId: id,
              assetId,
              sourceId,
              occurrence: { source: 'https://wallpaperdb/asset', id },
              timestamp: '2026-12-24T10:00:00.000Z',
            })
          )
        );
      }
      return {};
    }
  );
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  process.stdout.write(`OWNER_FIXTURE ${JSON.stringify({ url })}\n`);
  process.stdin.resume();
  await once(process.stdin, 'end');
} finally {
  await app.close();
  await service.close();
  await runtime.dispose();
}
