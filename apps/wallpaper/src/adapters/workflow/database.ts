import { databaseFailure } from '@wallpaperdb/telemetry';
import { drizzle } from 'drizzle-orm/node-postgres';
import { withPostgresClient } from '@wallpaperdb/connections/postgres';
import { Data, Effect } from 'effect';
import { WorkflowFailure } from '../../capabilities/creation/index.js';
import { databasePool } from '../database/index.js';

export class WorkflowPersistenceError extends Data.TaggedError('WorkflowPersistenceError')<{
  readonly message: string;
}> {}
class WorkflowDecisionDefect {
  constructor(readonly cause: unknown) {}
}
export function decide<A>(transition: () => A): A {
  try {
    return transition();
  } catch (cause) {
    throw new WorkflowDecisionDefect(cause);
  }
}
type Database = ReturnType<typeof drizzle>;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
export type Query = <A>(
  operation: string,
  run: (db: Database) => Promise<A>
) => Effect.Effect<A, WorkflowFailure>;

export const workflowDatabase = (databaseUrl: string) =>
  Effect.gen(function* () {
    const pool = yield* databasePool(databaseUrl, 'wallpaper.workflow', {
      max: 10,
      connectionTimeoutMillis: 2000,
      statement_timeout: 5000,
      idle_in_transaction_session_timeout: 5000,
    });
    const query: Query = (operation, run) =>
      Effect.tryPromise({
        try: (signal) =>
          withPostgresClient(pool, (client) => run(drizzle(client)), {
            signal,
            onAborted: () =>
              new WorkflowPersistenceError({ message: 'Wallpaper operation cancelled' }),
            failOnConnectionError: true,
          }),
        catch: (cause) => new WorkflowFailure({ operation, cause: databaseFailure(cause) }),
      }).pipe(
        Effect.catchTag('WorkflowFailure', (failure) =>
          failure.cause instanceof WorkflowDecisionDefect
            ? Effect.die(failure.cause.cause)
            : Effect.fail(failure)
        ),
        Effect.tapError((error) =>
          Effect.logError('Wallpaper persistence unavailable', { operation, cause: error.cause })
        ),
        Effect.withSpan(`wallpaper.persistence.${operation}`)
      );
    return query;
  });
