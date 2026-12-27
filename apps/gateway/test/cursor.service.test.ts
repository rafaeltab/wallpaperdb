import { describe, expect, layer } from '@effect/vitest';
import { Effect } from 'effect';
import {
  createCursorAdapters,
  cursorsDsl,
  defaultCursorConfig,
  forgeSignedCursor,
  signedCursorAdapter,
} from './dsl/protocols/cursor-protocol.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

describe('Pagination cursor adapters', drivenAdapterUnitTests, () => {
  layer(signedCursorAdapter())('Signed pagination cursor adapter', (it) => {
    it.effect(
      'preserves mixed score/identity positions and retains the pre-migration envelope',
      () =>
        Effect.gen(function* () {
          yield* cursorsDsl.setTime(1_000);
          const cursor = yield* cursorsDsl.issue([42, 'wlpr_a']);

          expect(cursorsDsl.inspectEnvelope(cursor)).toEqual({
            payload: JSON.stringify({ values: [42, 'wlpr_a'], timestamp: 1000 }),
            signature: expect.stringMatching(/^[0-9a-f]{64}$/),
          });
          yield* cursorsDsl.expectDecoded(cursor, [42, 'wlpr_a']);
        })
    );

    it.effect.each([
      '',
      'not-base64',
      Buffer.from('null').toString('base64url'),
      Buffer.from('{}').toString('base64url'),
      Buffer.from(JSON.stringify({ payload: '{}', signature: '0'.repeat(64) })).toString(
        'base64url'
      ),
      Buffer.from(JSON.stringify({ payload: '{}', signature: 'a' })).toString('base64url'),
      forgeSignedCursor({ values: ['wlpr_a'], timestamp: 'wrong' }),
      forgeSignedCursor({ values: ['wlpr_a'] }),
      forgeSignedCursor({ values: [true], timestamp: 0 }),
      forgeSignedCursor({ values: { id: 'wlpr_a' }, timestamp: 0 }),
      forgeSignedCursor({ values: [null], timestamp: 0 }),
      forgeSignedCursor({ values: ['wlpr_a'], timestamp: 1001 }),
    ])(
      'rejects malformed, tampered, and future cursors without exposing a parser error: %s',
      (cursor) =>
        Effect.gen(function* () {
          yield* cursorsDsl.setTime(1000);
          yield* cursorsDsl.expectInvalid(cursor);
        })
    );

    it.effect('rejects a valid cursor signed by a different key', () =>
      Effect.gen(function* () {
        yield* cursorsDsl.setTime(0);
        const encoded = yield* cursorsDsl.issueWithSecret(['wlpr_a'], 'another-signing-key');
        yield* cursorsDsl.expectInvalid(encoded);
      })
    );
  });

  for (const [name, adapter] of createCursorAdapters()) {
    layer(adapter)(`${name} cursor lifetime contract`, (it) => {
      it.effect('accepts the expiration boundary and rejects the next millisecond', () =>
        Effect.gen(function* () {
          yield* cursorsDsl.setTime(0);
          const cursor = yield* cursorsDsl.issue([42, 'wlpr_a']);

          yield* cursorsDsl.setTime(defaultCursorConfig.expirationMs);
          yield* cursorsDsl.expectDecoded(cursor, [42, 'wlpr_a']);

          yield* cursorsDsl.setTime(defaultCursorConfig.expirationMs + 1);
          yield* cursorsDsl.expectInvalid(cursor);
        })
      );

      it.effect('issuing the same position again does not extend an earlier cursor lifetime', () =>
        Effect.gen(function* () {
          yield* cursorsDsl.setTime(0);
          const original = yield* cursorsDsl.issue(['wlpr_a']);
          yield* cursorsDsl.setTime(100);
          const later = yield* cursorsDsl.issue(['wlpr_a']);

          yield* cursorsDsl.setTime(defaultCursorConfig.expirationMs + 1);
          yield* cursorsDsl.expectInvalid(original);
          yield* cursorsDsl.expectDecoded(later, ['wlpr_a']);
        })
      );
    });
  }
});
