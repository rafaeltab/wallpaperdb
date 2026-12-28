import { Effect, Layer } from 'effect';
import { erasuresLayer } from '../../src/adapters/erasure/index.js';
import {
  ErasureCommands,
  ErasureLedger,
  ErasureResults,
  IdentityDeletion,
} from '../../src/capabilities/erasure/index.js';

const unexpected = () => Effect.die('Unexpected erasure port call');

/** For tests in which no answer to an erasure command arrives. */
export const noErasureResults = Layer.succeed(ErasureResults, {
  confirmed: () => Effect.die('Unexpected erasure confirmation'),
  refused: () => Effect.succeed('ignored'),
});

/** For non-erasure tests that only begin an erasure in Postgres without external ports. */
export const erasureOnlyLayer = erasuresLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(IdentityDeletion, { delete: unexpected }),
      Layer.succeed(ErasureCommands, { send: unexpected }),
      Layer.succeed(ErasureLedger, { record: unexpected })
    )
  )
);
