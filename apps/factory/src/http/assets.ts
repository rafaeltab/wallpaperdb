import { serveAssets as registerAssets } from '@wallpaperdb/factory-http-contract';
import type { FastifyInstance } from 'fastify';

/** Both the bundled release and source-run backend serve the same Vite build. */
export function serveAssets(
  app: FastifyInstance,
  root = new URL(
    import.meta.url.endsWith('/main.js') ? './frontend/' : '../../dist/frontend/',
    import.meta.url
  )
) {
  registerAssets(app, root);
}
