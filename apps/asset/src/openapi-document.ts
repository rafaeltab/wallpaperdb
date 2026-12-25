import { Effect, Layer } from 'effect';
import { AuthorAuthentication } from './adapters/authors/index.js';
import { AnalysisInputs } from './capabilities/analysis-inputs/index.js';
import { AvailabilityProbe, availabilityLayer } from './capabilities/availability/index.js';
import { BulkGeneration } from './capabilities/bulk-generation/index.js';
import { AssetDelivery } from './capabilities/delivery/index.js';
import { FirstSources } from './capabilities/first-sources/index.js';
import { Inspection } from './capabilities/inspection/index.js';
import { Sources, TemporaryPictures } from './capabilities/sources/index.js';
import { createHttpApp } from './http/index.js';

const services = Layer.merge(
  availabilityLayer.pipe(
    Layer.provide(
      Layer.succeed(AvailabilityProbe, {
        inspect: () =>
          Effect.succeed({ database: false, s3: false, nats: false, consumer: false, otel: false }),
      })
    )
  ),
  Layer.succeed(AssetDelivery, {
    wallpaper: () => Effect.succeed({ _tag: 'NotFound' }),
    picture: () => Effect.succeed({ _tag: 'NotFound' }),
  })
);

const sourceServices = Layer.merge(
  Layer.succeed(AuthorAuthentication, { verify: () => Effect.succeed(null) }),
  Layer.succeed(Sources, {
    selectDefault: () => Effect.succeed({ kind: 'unavailable' }),
    withdraw: () => Effect.succeed({ kind: 'unavailable' }),
    policy: () => Effect.die('Documentation only'),
    list: () => Effect.die('Documentation only'),
    create: () => Effect.die('Documentation only'),
    status: () => Effect.die('Documentation only'),
    upload: () => Effect.die('Documentation only'),
    cancel: () => Effect.die('Documentation only'),
    accept: () => Effect.die('Documentation only'),
    original: () => Effect.die('Documentation only'),
    deliver: () => Effect.die('Documentation only'),
  })
);
const temporaryPictureServices = Layer.merge(
  Layer.succeed(AuthorAuthentication, { verify: () => Effect.succeed(null) }),
  Layer.succeed(TemporaryPictures, {
    upload: () => Effect.die('Documentation only'),
    crop: () => Effect.die('Documentation only'),
  })
);
const inspectionServices = Layer.succeed(Inspection, {
  metadata: () => Effect.die('Documentation only'),
  capabilities: () => Effect.die('Documentation only'),
  run: () => Effect.die('Documentation only'),
});
const bulkGenerationServices = Layer.succeed(BulkGeneration, {
  configuration: () => Effect.die('Documentation only'),
  plan: () => Effect.die('Documentation only'),
  inspect: () => Effect.die('Documentation only'),
  advance: () => Effect.die('Documentation only'),
  start: () => Effect.die('Documentation only'),
  pause: () => Effect.die('Documentation only'),
  resume: () => Effect.die('Documentation only'),
  run: () => Effect.die('Documentation only'),
  execute: () => Effect.die('Documentation only'),
});
const firstSourceServices = Layer.succeed(FirstSources, {
  submit: () => Effect.die('Documentation only'),
  accept: () => Effect.die('Documentation only'),
});
const analysisInputServices = Layer.succeed(AnalysisInputs, {
  inspect: () => Effect.die('Documentation only'),
  open: () => Effect.die('Documentation only'),
});
/** The published OpenAPI document, built from the routes with documentation-only services. */
export async function openApiDocument() {
  const app = await createHttpApp({ nodeEnv: 'development', port: 3003 }, services, {
    sourceServices,
    temporaryPictureServices,
    inspectionServices,
    bulkGenerationServices,
    analysisInputServices,
    firstSourceServices,
  });
  try {
    return app.swagger();
  } finally {
    await app.close();
  }
}
