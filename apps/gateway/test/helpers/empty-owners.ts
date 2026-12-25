import { type BackfillEntity, registerBackfillRoute } from '@wallpaperdb/backfill';
import Fastify from 'fastify';

/** The owners that fill new indices, reduced to backfill routes on one origin. They own nothing but
 * `owned`. */
export async function serveEmptyOwners(owned: Readonly<Record<string, BackfillEntity[]>> = {}) {
  const token = 'gateway-backfill-token-of-more-than-32-characters';
  const app = Fastify();
  for (const collection of ['profiles', 'wallpapers', 'asset-colors', 'asset-capabilities'])
    registerBackfillRoute(app, {
      collection,
      token,
      read: async () => ({ entities: owned[collection] ?? [] }),
    });
  const origin = await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    origin,
    environment: {
      USER_SERVICE_URL: origin,
      WALLPAPER_SERVICE_URL: origin,
      COLOR_EXTRACTOR_SERVICE_URL: origin,
      ASSET_PRIVATE_URL: origin,
      GATEWAY_BACKFILL_SERVICE_TOKEN: token,
    },
    close: () => app.close(),
  };
}
