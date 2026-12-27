import { Effect, Layer } from 'effect';
import { Erasures } from '../../src/capabilities/erasure/index.js';

const unexpected = () => Effect.die('Unexpected erasure operation');

/** For tests in which no answer to an erasure command arrives. */
export const noErasureResults = Layer.succeed(Erasures, {
  request: unexpected,
  identityDeleted: unexpected,
  receipt: unexpected,
  recordDue: unexpected,
  deleteIdentities: unexpected,
  sendDue: unexpected,
  confirmed: () => Effect.die('Unexpected erasure confirmation'),
  refused: () => Effect.succeed('ignored'),
  removeExpired: unexpected,
  replay: unexpected,
});
