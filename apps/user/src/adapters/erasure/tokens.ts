import { createHash, randomBytes } from 'node:crypto';
import { Effect, Layer } from 'effect';
import { ReceiptTokens } from '../../capabilities/erasure/index.js';

const tokenBytes = 32;
const shape = /^[A-Za-z0-9_-]{43}$/;
/** The token has too much entropy to guess, so its hash needs no salt or work factor. */
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export const receiptTokensLayer = Layer.succeed(
  ReceiptTokens,
  ReceiptTokens.of({
    issue: () =>
      Effect.sync(() => {
        const token = randomBytes(tokenBytes).toString('base64url');
        return { token, hash: hash(token) };
      }),
    hash: (token) => (shape.test(token) ? hash(token) : null),
  })
);
