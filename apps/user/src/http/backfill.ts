import { registerBackfillRoute } from '@wallpaperdb/backfill';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Profiles } from '../capabilities/profile/index.js';
import type { Execution } from './execution.js';

export async function registerProfileBackfill(
  app: FastifyInstance,
  execution: Execution,
  token: string | undefined
) {
  await app.register(async (scope) => {
    // The route authenticates Gateway itself, so User sign-in must not refuse it first.
    scope.addHook('onRoute', (route) => {
      route.config = { ...route.config, skipAuth: true };
    });
    registerBackfillRoute(scope, {
      collection: 'profiles',
      token,
      read: ({ after, limit, signal }) =>
        execution.runWithSignal(
          // One Profile too many shows whether another page follows.
          Profiles.use((profiles) => profiles.listPublic({ after, limit: limit + 1 })).pipe(
            Effect.map((found) => {
              const page = found.slice(0, limit);
              return {
                entities: page.map((snapshot) => ({
                  id: snapshot.id,
                  revision: snapshot.version,
                  snapshot,
                })),
                nextCursor: found.length > limit ? page.at(-1)?.id : undefined,
              };
            })
          ),
          signal
        ),
    });
  });
}
