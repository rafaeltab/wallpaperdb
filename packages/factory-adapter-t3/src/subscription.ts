import { z } from 'zod';
import WebSocket from 'ws';
import { T3AdapterError } from './errors.js';

interface Subscription {
  id: string;
  method: string;
  payload: object;
  once?: boolean;
}
const chunk = z.object({
  _tag: z.literal('Chunk'),
  requestId: z.string(),
  values: z.array(z.unknown()),
});
const frame = z.object({ _tag: z.string() }).passthrough();

/** Acknowledgement follows durable application, so failed publication can replay.
 * Credentials stay in the upgrade headers, never in URLs. */
export async function t3Subscription(config: {
  origin: string;
  token: string;
  signal: AbortSignal;
  requests: readonly Subscription[];
  apply: (id: string, values: readonly unknown[]) => Promise<void>;
}): Promise<void> {
  config.signal.throwIfAborted();
  const url = new URL('/ws', config.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('orchestrationProtocol', '2');
  if (config.signal.aborted) return;
  const socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${config.token}` },
    maxPayload: 64 * 1024 * 1024,
    handshakeTimeout: 15_000,
  });
  await new Promise<void>((resolve, reject) => {
    let finished = false;
    let pending = Promise.resolve();
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(opening);
      config.signal.removeEventListener('abort', abort);
      socket.terminate();
      void pending.finally(() => (error ? reject(error) : resolve())).catch(reject);
    };
    const abort = () => finish();
    const opening = setTimeout(
      () => finish(new T3AdapterError({ message: 'T3 observer WebSocket opening timed out' })),
      15_000
    );
    config.signal.addEventListener('abort', abort, { once: true });
    if (config.signal.aborted) {
      abort();
      return;
    }
    socket.addEventListener('open', () => {
      clearTimeout(opening);
      for (const request of config.requests)
        socket.send(
          JSON.stringify({
            _tag: 'Request',
            id: request.id,
            tag: request.method,
            payload: request.payload,
            headers: [],
          })
        );
    });

    function parseKnownChunk(message: z.infer<typeof frame>) {
      const value = chunk.parse(message);
      if (!config.requests.some((request) => request.id === value.requestId))
        throw new T3AdapterError({ message: 'Unknown T3 observation stream' });
      return value;
    }

    function applyOnceExit(message: z.infer<typeof frame>) {
      const request = config.requests.find((request) => request.id === message.requestId);
      const success = z
        .object({ _tag: z.literal('Success'), value: z.unknown() })
        .safeParse(message.exit);
      if (request?.once && success.success) {
        return config.apply(request.id, [success.data.value]);
      }
      throw new T3AdapterError({
        message: 'T3 observation subscription ended',
        cause: message.exit ?? message,
      });
    }

    socket.addEventListener('message', (event) => {
      if (finished) return;
      pending = pending.then(async () => {
        const decoded: unknown = JSON.parse(z.string().parse(event.data));
        for (const raw of Array.isArray(decoded) ? decoded : [decoded]) {
          const message = frame.parse(raw);
          switch (message._tag) {
            case 'Ping':
              socket.send(JSON.stringify({ _tag: 'Pong' }));
              break;
            case 'Chunk': {
              const value = parseKnownChunk(message);
              await config.apply(value.requestId, value.values);
              if (!finished && socket.readyState === WebSocket.OPEN)
                socket.send(JSON.stringify({ _tag: 'Ack', requestId: value.requestId }));
              break;
            }
            case 'Exit':
            case 'Defect':
              await applyOnceExit(message);
              finish();
              break;
          }
        }
      });
      void pending.catch((cause) =>
        finish(
          new T3AdapterError({
            message: 'T3 observer could not apply subscription update',
            cause,
          })
        )
      );
    });
    socket.addEventListener('error', () =>
      finish(new T3AdapterError({ message: 'T3 observer WebSocket failed' }))
    );
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      finish(
        new T3AdapterError({
          message: `T3 observer authentication failed: HTTP ${response.statusCode}`,
        })
      );
    });
    socket.addEventListener('close', () =>
      finish(
        config.signal.aborted
          ? undefined
          : new T3AdapterError({ message: 'T3 observer WebSocket disconnected' })
      )
    );
  });
}

export async function t3ReadRpc(config: {
  origin: string;
  token: string;
  signal: AbortSignal;
  method: string;
  payload: object;
}): Promise<unknown> {
  const signal = AbortSignal.any([config.signal, AbortSignal.timeout(30000)]);
  let result: unknown;
  await t3Subscription({
    ...config,
    signal,
    requests: [{ id: 'read', method: config.method, payload: config.payload, once: true }],
    apply: async (_id, values) => {
      result = values[0];
    },
  });
  signal.throwIfAborted();
  return result;
}
