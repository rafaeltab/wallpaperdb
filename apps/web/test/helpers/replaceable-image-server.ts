import type { Plugin } from 'vite';

const prefix = '/__test__/replaceable-image/';

/** Serves the bytes last PUT to a token below every path of that token. Clients must revalidate
 * them, as they must for an Asset. */
export function replaceableImagePlugin(): Plugin {
  const images = new Map<string, { bytes: Buffer; version: number }>();
  return {
    name: 'wallpaperdb-test-replaceable-image',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const { pathname } = new URL(req.url ?? '', 'http://localhost');
        if (!pathname.startsWith(prefix)) return next();
        const token = pathname.slice(prefix.length).split('/')[0];
        const image = images.get(token);
        if (req.method === 'PUT') {
          const chunks: Buffer[] = [];
          req.on('data', (chunk: Buffer) => chunks.push(chunk));
          req.on('end', () => {
            images.set(token, {
              bytes: Buffer.concat(chunks),
              version: (image?.version ?? 0) + 1,
            });
            res.writeHead(204).end();
          });
          return;
        }
        if (!image) return res.writeHead(404).end();
        const etag = `"${image.version}"`;
        const headers = { 'Cache-Control': 'public, no-cache', ETag: etag };
        if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();
        res.writeHead(200, { ...headers, 'Content-Type': 'image/png' }).end(image.bytes);
      });
    },
  };
}
