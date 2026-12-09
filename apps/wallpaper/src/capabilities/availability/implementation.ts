import { DateTime, Effect, Layer } from 'effect';

import { Availability, AvailabilityProbe } from './contract.js';
import * as messages from './messages.js';

export const availabilityLayer = Layer.effect(
  Availability,
  Effect.gen(function* () {
    const probe = yield* AvailabilityProbe;
    return Availability.of({
      ready: Effect.fn('availability.ready')(function* (
        shuttingDown: boolean,
        initialized: boolean
      ) {
        const now = yield* DateTime.now;
        const checks = !shuttingDown && initialized ? yield* probe.inspect() : undefined;
        const connected = checks?.database === true && checks.nats;
        return {
          ready: connected,
          timestamp: DateTime.formatIso(now),
          ...(shuttingDown
            ? { reason: messages.shuttingDown }
            : !initialized
              ? { reason: messages.notInitialized }
              : !connected
                ? { reason: messages.connectionsUnavailable }
                : {}),
        };
      }),
      health: Effect.fn('availability.health')(function* (shuttingDown: boolean) {
        const startedAt = yield* DateTime.now;
        if (shuttingDown)
          return {
            status: 'shutting_down' as const,
            checks: {},
            timestamp: DateTime.formatIso(startedAt),
          };
        const checks = yield* probe.inspect();
        const finishedAt = yield* DateTime.now;
        return {
          status: Object.values(checks).every(Boolean)
            ? ('healthy' as const)
            : Object.values(checks).some(Boolean)
              ? ('degraded' as const)
              : ('unhealthy' as const),
          checks,
          timestamp: DateTime.formatIso(finishedAt),
          totalDurationMs: DateTime.toEpochMillis(finishedAt) - DateTime.toEpochMillis(startedAt),
        };
      }),
    });
  })
);
