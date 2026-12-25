import type { IncomingHttpHeaders } from 'node:http';
import { registerBackfillRoute } from '@wallpaperdb/backfill';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Creation } from '../capabilities/creation/index.js';

export function registerWallpaperBackfill(
  app: FastifyInstance,
  token: string | undefined,
  run: <A, E>(
    effect: Effect.Effect<A, E, Creation>,
    headers: IncomingHttpHeaders,
    signal: AbortSignal
  ) => Promise<A>
) {
  registerBackfillRoute(app, {
    collection: 'wallpapers',
    token,
    read: ({ after, limit, headers, signal }) =>
      run(
        Creation.use((creation) => creation.listPublished({ after, limit: limit + 1 })).pipe(
          Effect.map((found) => {
            const page = found.slice(0, limit);
            return {
              entities: page.map((snapshot) => ({
                id: snapshot.wallpaperId,
                revision: snapshot.version,
                snapshot,
              })),
              nextCursor: found.length > limit ? page.at(-1)?.wallpaperId : undefined,
            };
          })
        ),
        headers,
        signal
      ),
  });
}
