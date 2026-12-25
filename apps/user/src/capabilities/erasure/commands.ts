import { Clock, Effect, Layer } from 'effect';
import { ErasureCommands, ErasureDispatch, ErasureResults, ErasureStore } from './contract.js';

const LEASE_MS = 60_000;
const BATCH = 100;
/** A stored command normally gets its answer within seconds. */
const FIRST_REPEAT_MS = 60_000;
/** Low enough that a stream with a 7-day limit always holds the command, and high enough that a long
 * outage doesn't fill it. */
const MAX_REPEAT_MS = 6 * 3_600_000;
const RETRY_MS = 30_000;
/** A refusal lasts until an operator changes the owner's configuration. */
const REFUSED_RETRY_MS = 3_600_000;

const now = Clock.currentTimeMillis;

export const erasureDispatchLayer = Layer.effect(
  ErasureDispatch,
  Effect.gen(function* () {
    const store = yield* ErasureStore;
    const commands = yield* ErasureCommands;
    const sendNext = Effect.gen(function* () {
      const at = yield* now;
      const command = yield* store.claimCommand(new Date(at), new Date(at + LEASE_MS));
      if (!command) return 'idle' as const;
      const sent = yield* commands
        .send(command)
        .pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
      const delay = sent
        ? Math.min(MAX_REPEAT_MS, FIRST_REPEAT_MS * 2 ** Math.min(command.attempts, 12))
        : RETRY_MS;
      yield* store.postponeCommand(command.id, new Date((yield* now) + delay));
      return sent ? ('completed' as const) : ('failed' as const);
    });
    return ErasureDispatch.of({
      sendDue: Effect.fn('erasure.send-commands')(function* (isStopping = () => false) {
        const result = { completed: 0, failed: 0 };
        for (let count = 0; count < BATCH && !isStopping(); count++) {
          const outcome = yield* sendNext;
          if (outcome === 'idle') break;
          result[outcome]++;
        }
        return result;
      }),
    });
  })
);

export const erasureResultsLayer = Layer.effect(
  ErasureResults,
  Effect.gen(function* () {
    const store = yield* ErasureStore;
    const outcome = (known: boolean) => (known ? ('applied' as const) : ('ignored' as const));
    return ErasureResults.of({
      confirmed: Effect.fn('erasure.command-confirmed')((confirmation) =>
        now.pipe(
          Effect.flatMap((at) => store.confirmCommand(confirmation, new Date(at))),
          Effect.map(outcome)
        )
      ),
      refused: Effect.fn('erasure.command-refused')((commandId) =>
        now.pipe(
          Effect.flatMap((at) => store.replaceCommand(commandId, new Date(at + REFUSED_RETRY_MS))),
          Effect.map(outcome)
        )
      ),
    });
  })
);
