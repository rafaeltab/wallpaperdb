import { once } from 'node:events';
import { createServer } from 'node:http';

/** Forwards to OpenSearch, but holds the first document written to one index until it is released. */
export async function holdFirstWrite(target: string, index: string) {
  let onHeld = () => {};
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    onHeld = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting = true;
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const path = request.url ?? '/';
      const writes = [`/${index}/_doc/`, `/${index}/_create/`].some((start) =>
        path.startsWith(start)
      );
      if (waiting && writes && request.method === 'PUT') {
        waiting = false;
        onHeld();
        await released;
      }
      const { authorization, 'content-type': contentType } = request.headers;
      const answer = await fetch(new URL(path, target), {
        method: request.method,
        headers: {
          ...(authorization ? { authorization } : {}),
          ...(contentType ? { 'content-type': contentType } : {}),
        },
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      const body = Buffer.from(await answer.arrayBuffer());
      response.writeHead(answer.status, {
        'content-type': answer.headers.get('content-type') ?? 'application/json',
      });
      response.end(body);
    } catch {
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  return {
    url: `http://127.0.0.1:${address.port}`,
    held,
    release,
    async close() {
      release();
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
