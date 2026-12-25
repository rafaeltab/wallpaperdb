import { type BackfillRead, registerBackfillRoute } from '@wallpaperdb/backfill';
import Fastify from 'fastify';

/** User, reduced to its backfill route. It owns no Profiles by default. */
export async function serveProfileOwner(read: BackfillRead = async () => ({ entities: [] })) {
  const token = 'gateway-backfill-token-of-more-than-32-characters';
  const app = Fastify();
  registerBackfillRoute(app, { collection: 'profiles', token, read });
  const origin = await app.listen({ port: 0, host: '127.0.0.1' });
  return { origin, token, close: () => app.close() };
}
