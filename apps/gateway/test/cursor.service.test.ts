import { describe, expect, layer } from '@effect/vitest';
import { Effect } from 'effect';
import { gatewayDsl } from './dsl/index.js';
import { drivenAdapterUnitTests } from './tags.js';

const { cursors } = gatewayDsl;

describe('Pagination cursor adapters', drivenAdapterUnitTests, () => {
  layer(cursors.signedAdapter())('Signed pagination cursor adapter', (it) => {
    it.effect(
      'preserves mixed score/identity positions and retains the pre-migration envelope',
      () =>
        Effect.gen(function* () {
          yield* cursors.setTime(1_000);
          const cursor = yield* cursors.issue([42, 'wlpr_a']);

          expect(cursors.inspectEnvelope(cursor)).toEqual({
            payload: JSON.stringify({ values: [42, 'wlpr_a'], timestamp: 1000 }),
            signature: expect.stringMatching(/^[0-9a-f]{64}$/),
          });
          yield* cursors.expectDecoded(cursor, [42, 'wlpr_a']);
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
      cursors.forgeSigned({ values: ['wlpr_a'], timestamp: 'wrong' }),
      cursors.forgeSigned({ values: ['wlpr_a'] }),
      cursors.forgeSigned({ values: [true], timestamp: 0 }),
      cursors.forgeSigned({ values: { id: 'wlpr_a' }, timestamp: 0 }),
      cursors.forgeSigned({ values: [null], timestamp: 0 }),
      cursors.forgeSigned({ values: ['wlpr_a'], timestamp: 1001 }),
    ])(
      'rejects malformed, tampered, and future cursors without exposing a parser error: %s',
      (cursor) =>
        Effect.gen(function* () {
          yield* cursors.setTime(1000);
          yield* cursors.expectInvalid(cursor);
        })
    );

    it.effect('rejects a valid cursor signed by a different key', () =>
      Effect.gen(function* () {
        yield* cursors.setTime(0);
        const encoded = yield* cursors.issueWithSecret(['wlpr_a'], 'another-signing-key');
        yield* cursors.expectInvalid(encoded);
      })
    );
  });

  for (const [name, adapter] of cursors.adapters()) {
    layer(adapter)(`${name} cursor lifetime contract`, (it) => {
      it.effect('accepts the expiration boundary and rejects the next millisecond', () =>
        Effect.gen(function* () {
          yield* cursors.setTime(0);
          const cursor = yield* cursors.issue([42, 'wlpr_a']);

          yield* cursors.setTime(cursors.defaultConfig.expirationMs);
          yield* cursors.expectDecoded(cursor, [42, 'wlpr_a']);

          yield* cursors.setTime(cursors.defaultConfig.expirationMs + 1);
          yield* cursors.expectInvalid(cursor);
        })
      );

      it.effect('issuing the same position again does not extend an earlier cursor lifetime', () =>
        Effect.gen(function* () {
          yield* cursors.setTime(0);
          const original = yield* cursors.issue(['wlpr_a']);
          yield* cursors.setTime(100);
          const later = yield* cursors.issue(['wlpr_a']);

          yield* cursors.setTime(cursors.defaultConfig.expirationMs + 1);
          yield* cursors.expectInvalid(original);
          yield* cursors.expectDecoded(later, ['wlpr_a']);
        })
      );
    });
  }
});
