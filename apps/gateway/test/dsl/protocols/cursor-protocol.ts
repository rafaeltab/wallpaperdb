import crypto from 'node:crypto';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { expect } from 'vitest';
import { CatalogueCursors, type CursorValue } from '../../../src/capabilities/catalogue/index.js';
import { signedCursorsLayer } from '../../../src/cursors/index.js';
import { ControlledCursors } from './catalogue-protocol.js';

export interface CursorProtocolConfig {
  readonly secret: string;
  readonly expirationMs: number;
}

export const defaultCursorConfig: CursorProtocolConfig = {
  secret: 'test-secret-that-is-definitely-long-enough',
  expirationMs: 60_000,
};

export function forgeSignedCursor(payload: unknown, secret = defaultCursorConfig.secret): string {
  const text = JSON.stringify(payload);
  const signature = crypto.createHmac('sha256', secret).update(text).digest('hex');
  return Buffer.from(JSON.stringify({ payload: text, signature })).toString('base64url');
}

export function createCursorAdapters(config: CursorProtocolConfig = defaultCursorConfig) {
  return [
    ['Signed', signedCursorsLayer(config)],
    ['Controlled', Layer.sync(CatalogueCursors, () => new ControlledCursors(config.expirationMs))],
  ] as const;
}

export function signedCursorAdapter(config: CursorProtocolConfig = defaultCursorConfig) {
  return signedCursorsLayer(config);
}

export const cursorsDsl = {
  setTime(ms: number) {
    return TestClock.setTime(ms);
  },

  issue(values: CursorValue[]) {
    return CatalogueCursors.use((cursors) => cursors.encode(values));
  },

  issueWithSecret(values: CursorValue[], secret: string, config = defaultCursorConfig) {
    return CatalogueCursors.use((cursors) => cursors.encode(values)).pipe(
      Effect.provide(signedCursorsLayer({ ...config, secret }))
    );
  },

  decode(cursor: string) {
    return CatalogueCursors.use((cursors) => cursors.decode(cursor));
  },

  expectDecoded(cursor: string, expectedValues: CursorValue[]) {
    return Effect.gen(function* () {
      const outcome = yield* cursorsDsl.decode(cursor);
      expect(outcome).toEqual({ _tag: 'Decoded', values: expectedValues });
    });
  },

  expectInvalid(cursor: string) {
    return Effect.gen(function* () {
      const outcome = yield* cursorsDsl.decode(cursor);
      expect(outcome).toEqual({ _tag: 'InvalidCursor' });
    });
  },

  inspectEnvelope(cursor: string) {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      payload: string;
      signature: string;
    };
  },
};
