import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';

const compress = promisify(gzip);
/** Below this size the headers outweigh the savings. */
const minimumBytes = 1024;

/** Lets the board load over a slow remote link. Hijacked event streams stay uncompressed.
 * ETags stay strong because they name entity versions, which clients send back as If-Match. */
export function compressResponses(app: FastifyInstance) {
  app.addHook('onSend', async (request, reply, payload) => {
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    if (Buffer.byteLength(payload) < minimumBytes) return payload;
    reply.header('vary', 'accept-encoding');
    if (!acceptsGzip(request.headers['accept-encoding'])) return payload;
    reply.header('content-encoding', 'gzip').removeHeader('content-length');
    return compress(payload);
  });
}

function acceptsGzip(header: string | string[] | undefined) {
  return String(header ?? '')
    .split(',')
    .some((entry) => /^\s*gzip\s*(;\s*q=(1|0\.\d*[1-9]).*)?$/i.test(entry));
}
