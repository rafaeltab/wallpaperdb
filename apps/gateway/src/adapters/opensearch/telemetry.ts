import { recordCounter, recordHistogram } from '@wallpaperdb/telemetry';
import { Clock, Effect, Exit } from 'effect';

export const measure = Effect.fnUntraced(function* <T, E>(
  operation: string,
  request: Effect.Effect<T, E>
) {
  const start = yield* Clock.currentTimeMillis;
  return yield* request.pipe(
    Effect.onExit((exit) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((end) =>
          recordTelemetry(() => {
            const attributes = {
              'opensearch.operation': operation,
              'operation.success': Exit.isSuccess(exit),
            };
            recordCounter('opensearch.operation.total', 1, attributes);
            recordHistogram('opensearch.operation.duration_ms', end - start, attributes);
          })
        )
      )
    )
  );
});

export function recordTelemetry(record: () => void): Effect.Effect<void> {
  return Effect.try(record).pipe(Effect.ignore);
}
