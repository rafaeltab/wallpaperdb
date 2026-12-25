import { registerBackfillRoute } from '@wallpaperdb/backfill';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Creation } from '../capabilities/creation/index.js';

export function registerWallpaperBackfill(
  app: FastifyInstance,
  token: string | undefined,
  run: <A, E>(effect: Effect.Effect<A, E, Creation>, signal: AbortSignal) => Promise<A>
) {
  registerBackfillRoute(app, {
    collection: 'wallpapers',
    token,
    read: ({ after, limit, signal }) =>
      run(
        // One Wallpaper too many shows whether another page follows.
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
        signal
      ),
  });
}
