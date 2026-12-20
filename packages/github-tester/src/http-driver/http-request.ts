import type { IncomingMessage } from 'node:http';
import type { RecordedHttpRequest } from '../contract.js';

function headerValues(headers: NodeJS.Dict<string | string[]>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, [value].flat().join(', ')])
  );
}

/** Resolves once the whole request has arrived. */
export function receiveRequest(request: IncomingMessage): Promise<RecordedHttpRequest> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () =>
      resolve({
        method: request.method ?? '',
        path: request.url ?? '',
        headers: headerValues(request.headers),
        body: Buffer.concat(chunks).toString('utf8'),
      })
    );
  });
}
