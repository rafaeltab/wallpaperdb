import { Clock, Effect, Layer } from 'effect';
import {
  ErasureLedgerHistory,
  ErasureReplay,
  ErasureStore,
  type LedgerEntry,
  type ReplayOutcome,
} from './contract.js';

const DAY_MS = 86_400_000;
/** The same as after an erasure: outlasts the session tokens and late events of the User. */
const FENCE_MS = 14 * DAY_MS;
/** Backups live for 14 days. An entry lives for 21, so every entry that an older backup needs may
 * already be gone. */
const MAX_BACKUP_AGE_MS = 14 * DAY_MS;
const POLL_MS = 1_000;
const WAIT_MS = 600_000;

const now = Clock.currentTimeMillis;

export const erasureReplayLayer = Layer.effect(
  ErasureReplay,
  Effect.gen(function* () {
    const store = yield* ErasureStore;
    const history = yield* ErasureLedgerHistory;
    return ErasureReplay.of({
      run: Effect.fn('erasure.replay')(function* (restoredTo) {
        const startedAt = yield* now;
        const refused = (reason: Extract<ReplayOutcome, { _tag: 'Refused' }>['reason']) =>
          ({ _tag: 'Refused', reason }) as const;
        if (restoredTo.getTime() > startedAt) return refused('restored-to-future');
        if (restoredTo.getTime() < startedAt - MAX_BACKUP_AGE_MS)
          return refused('restored-too-far-back');
        const { createdAt, entries } = yield* history.read();
        if (createdAt > restoredTo) return refused('ledger-too-new');

        const erasures = new Map<string, LedgerEntry>();
        for (const entry of entries) erasures.set(entry.profileId, entry);
        for (const entry of erasures.values()) {
          const at = yield* now;
          yield* store.replay(entry, new Date(at), new Date(at + FENCE_MS));
        }

        const deadline = (yield* now) + WAIT_MS;
        for (;;) {
          const openCommands = yield* store.openCommands([...erasures.keys()]);
          if (openCommands === 0) return { _tag: 'Replayed', erasures: erasures.size } as const;
          if ((yield* now) >= deadline)
            return { _tag: 'Unfinished', erasures: erasures.size, openCommands } as const;
          yield* Effect.sleep(POLL_MS);
        }
      }),
    });
  })
);
