import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { receiptTokensLayer } from '../src/adapters/erasure/index.js';
import { ReceiptTokens } from '../src/capabilities/erasure/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const run = <A>(use: (tokens: ReceiptTokens) => A) =>
  Effect.runPromise(
    ReceiptTokens.use((tokens) => Effect.sync(() => use(tokens))).pipe(
      Effect.provide(receiptTokensLayer)
    )
  );

it('issues 256 random bits and recognizes them by their hash', drivenAdapterUnitTests, async () => {
  const issued = await Effect.runPromise(
    ReceiptTokens.use((tokens) => Effect.all([tokens.issue(), tokens.issue()])).pipe(
      Effect.provide(receiptTokensLayer)
    )
  );
  const [first, second] = issued;
  expect(Buffer.from(first.token, 'base64url')).toHaveLength(32);
  expect(first.token).toMatch(/^[\w-]{43}$/);
  expect(second.token).not.toBe(first.token);
  for (const { token, hash } of issued) {
    expect(await run((tokens) => tokens.hash(token))).toBe(hash);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  }
});

it.each(['', 'short', `${'a'.repeat(43)}a`, `${'a'.repeat(42)}/`, `${'a'.repeat(42)}é`])(
  'has no hash for the malformed token %j',
  drivenAdapterUnitTests,
  async (token) => {
    expect(await run((tokens) => tokens.hash(token))).toBeNull();
  }
);
