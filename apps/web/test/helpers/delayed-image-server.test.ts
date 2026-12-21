import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createDelayedImageMiddleware } from './delayed-image-server';
import { functionalDetailTests } from './tags';

interface RecordedResponse {
  statusCode: number;
  headers: Record<string, string | number>;
  body: Buffer | undefined;
  ended: boolean;
  destroyed: boolean;
  done: Promise<void>;
}

function createFakeRequest(
  method: string,
  url: string,
  options?: { headers?: Record<string, string>; body?: Uint8Array }
): IncomingMessage {
  const emitter = new EventEmitter();
  const req = Object.assign(emitter, {
    method,
    url,
    headers: options?.headers ?? {},
  }) as unknown as IncomingMessage;

  const body = options?.body;
  if (body !== undefined) {
    queueMicrotask(() => {
      emitter.emit('data', Buffer.from(body));
      emitter.emit('end');
    });
  } else if (method === 'POST') {
    queueMicrotask(() => {
      emitter.emit('end');
    });
  }

  return req;
}

function createFakeResponse(): { res: ServerResponse; state: RecordedResponse } {
  let resolveDone = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const state: RecordedResponse = {
    statusCode: 200,
    headers: {},
    body: undefined,
    ended: false,
    destroyed: false,
    done,
  };

  const res = {
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(code: number) {
      state.statusCode = code;
    },
    get writableEnded() {
      return state.ended;
    },
    setHeader(name: string, value: string | number) {
      state.headers[name.toLowerCase()] = value;
      return this;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        state.body = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      }
      state.ended = true;
      resolveDone();
      return this;
    },
    destroy() {
      state.destroyed = true;
      resolveDone();
      return this;
    },
  } as unknown as ServerResponse;

  return { res, state };
}

describe('delayed-image middleware', functionalDetailTests, () => {
  it('passes unrelated paths through to next', () => {
    const middleware = createDelayedImageMiddleware();
    const req = createFakeRequest('GET', '/other-path');
    const { res, state } = createFakeResponse();
    let calledNext = false;

    middleware(req, res, () => {
      calledNext = true;
    });

    expect(calledNext).toBe(true);
    expect(state.ended).toBe(false);
  });

  it('holds an image GET open until released with the provided bytes', async () => {
    const middleware = createDelayedImageMiddleware();
    const imagePath = '/__test__/delayed-image/token-1';

    const getReq = createFakeRequest('GET', imagePath);
    const getRes = createFakeResponse();
    let calledNext = false;
    middleware(getReq, getRes.res, () => {
      calledNext = true;
    });

    expect(calledNext).toBe(false);
    expect(getRes.state.ended).toBe(false);

    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const releaseReq = createFakeRequest('POST', `${imagePath}/release`, {
      headers: { 'content-type': 'image/png' },
      body: payload,
    });
    const releaseRes = createFakeResponse();
    middleware(releaseReq, releaseRes.res, () => {});

    await Promise.all([releaseRes.state.done, getRes.state.done]);

    expect(releaseRes.state.statusCode).toBe(204);
    expect(getRes.state.statusCode).toBe(200);
    expect(getRes.state.headers['content-type']).toBe('image/png');
    expect(getRes.state.headers['cache-control']).toBe('no-store');
    expect(getRes.state.body).toEqual(Buffer.from(payload));
  });

  it('fulfills immediately when release arrives before the image GET', async () => {
    const middleware = createDelayedImageMiddleware();
    const imagePath = '/__test__/delayed-image/token-early';
    const payload = new Uint8Array([1, 2, 3, 4]);

    const releaseReq = createFakeRequest('POST', `${imagePath}/release`, {
      headers: { 'content-type': 'image/png' },
      body: payload,
    });
    const releaseRes = createFakeResponse();
    middleware(releaseReq, releaseRes.res, () => {});
    await releaseRes.state.done;
    expect(releaseRes.state.statusCode).toBe(204);

    const getReq = createFakeRequest('GET', imagePath);
    const getRes = createFakeResponse();
    middleware(getReq, getRes.res, () => {});
    await getRes.state.done;

    expect(getRes.state.statusCode).toBe(200);
    expect(getRes.state.headers['content-type']).toBe('image/png');
    expect(getRes.state.headers['cache-control']).toBe('no-store');
    expect(getRes.state.body).toEqual(Buffer.from(payload));
  });

  it('aborts a held image request', () => {
    const middleware = createDelayedImageMiddleware();
    const imagePath = '/__test__/delayed-image/token-abort';

    const getReq = createFakeRequest('GET', imagePath);
    const getRes = createFakeResponse();
    middleware(getReq, getRes.res, () => {});

    const abortReq = createFakeRequest('POST', `${imagePath}/abort`);
    const abortRes = createFakeResponse();
    middleware(abortReq, abortRes.res, () => {});

    expect(abortRes.state.statusCode).toBe(204);
    expect(getRes.state.destroyed).toBe(true);
  });

  it('aborts an image GET when abort arrives first', () => {
    const middleware = createDelayedImageMiddleware();
    const imagePath = '/__test__/delayed-image/token-pre-abort';

    const abortReq = createFakeRequest('POST', `${imagePath}/abort`);
    const abortRes = createFakeResponse();
    middleware(abortReq, abortRes.res, () => {});
    expect(abortRes.state.statusCode).toBe(204);

    const getReq = createFakeRequest('GET', imagePath);
    const getRes = createFakeResponse();
    middleware(getReq, getRes.res, () => {});
    expect(getRes.state.destroyed).toBe(true);
  });

  it('handles repeated and unknown abort calls idempotently', () => {
    const middleware = createDelayedImageMiddleware();
    const imagePath = '/__test__/delayed-image/token-repeat-abort';

    const getReq = createFakeRequest('GET', imagePath);
    const getRes = createFakeResponse();
    middleware(getReq, getRes.res, () => {});

    const first = createFakeResponse();
    middleware(createFakeRequest('POST', `${imagePath}/abort`), first.res, () => {});
    const second = createFakeResponse();
    middleware(createFakeRequest('POST', `${imagePath}/abort`), second.res, () => {});
    const unknown = createFakeResponse();
    middleware(
      createFakeRequest('POST', '/__test__/delayed-image/token-unknown/abort'),
      unknown.res,
      () => {}
    );

    expect(first.state.statusCode).toBe(204);
    expect(second.state.statusCode).toBe(204);
    expect(unknown.state.statusCode).toBe(204);
    expect(getRes.state.destroyed).toBe(true);
  });
});
