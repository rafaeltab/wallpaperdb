import { DateTime, Effect, Layer } from 'effect';
import type { Health, Readiness } from './contract.js';
import { Availability, AvailabilityProbe } from './contract.js';
import * as messages from './messages.js';

export const availabilityLayer: Layer.Layer<Availability, never, AvailabilityProbe> = Layer.effect(
  Availability,
  Effect.gen(function* () {
    const probe = yield* AvailabilityProbe;
    const health = Effect.fn('availability.health')(function* (
      shuttingDown: boolean
    ): Effect.fn.Return<Health> {
      const startedAt = yield* DateTime.now;
      if (shuttingDown)
        return { status: 'shutting_down', checks: {}, timestamp: DateTime.formatIso(startedAt) };
      const checks = yield* probe.inspect();
      const finishedAt = yield* DateTime.now;
      const values = Object.values(checks);
      return {
        status: values.every(Boolean) ? 'healthy' : values.some(Boolean) ? 'degraded' : 'unhealthy',
        checks,
        timestamp: DateTime.formatIso(finishedAt),
        totalDurationMs: DateTime.toEpochMillis(finishedAt) - DateTime.toEpochMillis(startedAt),
      };
    });
    const ready = Effect.fn('availability.ready')(function* (
      shuttingDown: boolean,
      initialized: boolean
    ): Effect.fn.Return<Readiness> {
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      const unready = (reason: string) => ({ ready: false, timestamp, reason });
      if (shuttingDown) return unready(messages.shuttingDown);
      if (!initialized) return unready(messages.notInitialized);
      switch (yield* probe.catalogue()) {
        case 'backfilling':
          return unready(messages.backfilling);
        case 'catching-up':
          return unready(messages.catchingUp);
        case 'complete':
          return { ready: true, timestamp };
      }
    });
    return Availability.of({ health, ready });
  })
);
