import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

const DELAYED_IMAGE_PREFIX = '/__test__/delayed-image/';

interface ReleasedPayload {
  body: Buffer;
  contentType: string;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendImage(res: ServerResponse, payload: ReleasedPayload): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', payload.contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', payload.body.length);
  res.end(payload.body);
}

export function createDelayedImageMiddleware(): (
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void
) => void {
  const pending = new Map<string, ServerResponse>();
  const released = new Map<string, ReleasedPayload>();
  const aborted = new Set<string>();

  return (req, res, next) => {
    const pathname = (req.url ?? '').split('?')[0];
    if (!pathname.startsWith(DELAYED_IMAGE_PREFIX)) {
      next();
      return;
    }

    const rest = pathname.slice(DELAYED_IMAGE_PREFIX.length);
    const segments = rest.split('/').filter(Boolean);
    const token = segments[0];
    if (!token) {
      next();
      return;
    }

    // Any path below the token holds too, so the token URL can stand in for a service.
    if (req.method === 'GET') {
      if (aborted.delete(token)) {
        res.destroy();
        return;
      }
      const queued = released.get(token);
      if (queued) {
        released.delete(token);
        sendImage(res, queued);
        return;
      }
      pending.set(token, res);
      req.on('close', () => {
        if (pending.get(token) === res) {
          pending.delete(token);
        }
      });
      return;
    }

    if (req.method === 'POST' && segments.length === 2 && segments[1] === 'release') {
      const contentType =
        typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : 'image/png';
      void readBody(req)
        .then((body) => {
          aborted.delete(token);
          const payload = { body, contentType };
          const held = pending.get(token);
          if (held) {
            pending.delete(token);
            sendImage(held, payload);
          } else {
            released.set(token, payload);
          }
          res.statusCode = 204;
          res.end();
        })
        .catch(() => {
          if (!res.writableEnded) {
            res.destroy();
          }
        });
      return;
    }

    if (req.method === 'POST' && segments.length === 2 && segments[1] === 'abort') {
      released.delete(token);
      const held = pending.get(token);
      if (held) {
        pending.delete(token);
        held.destroy();
      } else {
        aborted.add(token);
      }
      res.statusCode = 204;
      res.end();
      return;
    }

    next();
  };
}

export function delayedImagePlugin(): Plugin {
  return {
    name: 'wallpaperdb-test-delayed-image',
    configureServer(server) {
      server.middlewares.use(createDelayedImageMiddleware());
    },
  };
}
