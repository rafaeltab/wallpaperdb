import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { once } from 'node:events';

export async function listen(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
export async function bodyOf(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}
export const assetToken = 'asset-analysis-token';
interface Input {
  readonly assetId: string;
  readonly sourceId: string;
  readonly bytes: Buffer;
  status?: number;
  headers?: Record<string, string>;
}
/** The HTTP contract of Asset's analysis inputs over in-memory bytes. */
export async function controlledAsset() {
  const inputs = new Map<string, Input>();
  const requests: { method: string; id: string }[] = [];
  const server = await listen((request, response) => {
    const id = decodeURIComponent((request.url ?? '').split('/').at(-1) ?? '');
    if (request.headers.authorization !== `Bearer ${assetToken}`) {
      response.writeHead(401).end();
      return;
    }
    requests.push({ method: request.method ?? '', id });
    const input = inputs.get(id);
    if (!input || (input.status ?? 200) !== 200) {
      response.writeHead(input?.status ?? 404).end();
      return;
    }
    response.writeHead(200, {
      'content-length': input.bytes.byteLength,
      'x-asset-id': input.assetId,
      'x-source-id': input.sourceId,
      'x-content-sha256': createHash('sha256').update(input.bytes).digest('hex'),
      ...input.headers,
    });
    response.end(request.method === 'HEAD' ? undefined : input.bytes);
  });
  return { ...server, inputs, requests };
}
