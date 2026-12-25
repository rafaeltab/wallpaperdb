import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import {
  Availability,
  AvailabilityProbe,
  availabilityLayer,
} from '../src/capabilities/availability/index.js';
import { capabilityTests } from './helpers/tags.js';
it.each([
  [{ database: true, nats: true, otel: true, consumer: true }, 'healthy'],
  [{ database: false, nats: true, otel: true, consumer: true }, 'degraded'],
  [{ database: false, nats: false, otel: false, consumer: false }, 'unhealthy'],
] as const)('reports dependency health %j', capabilityTests, async (checks, status) => {
  const layer = availabilityLayer.pipe(
    Layer.provide(Layer.succeed(AvailabilityProbe, { inspect: () => Effect.succeed(checks) }))
  );
  const health = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* Availability).health(false);
    }).pipe(Effect.provide(layer))
  );
  expect(health).toMatchObject({ status, checks });
});
it('reports shutdown without probing dependencies', capabilityTests, async () => {
  const layer = availabilityLayer.pipe(
    Layer.provide(Layer.succeed(AvailabilityProbe, { inspect: () => Effect.die('must not probe') }))
  );
  const health = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* Availability).health(true);
    }).pipe(Effect.provide(layer))
  );
  expect(health).toMatchObject({ status: 'shutting_down', checks: {} });
});
