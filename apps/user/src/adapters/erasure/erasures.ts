import { Clock, Effect, Layer } from 'effect';
import {
  authorizeErasureRequest,
  BATCH,
  commandRetryDelay,
  deduplicateLedgerEntries,
  ErasureCommands,
  ErasureLedger,
  ErasureLedgerHistory,
  ErasureResults,
  Erasures,
  fenceExpiry,
  IdentityDeletion,
  identityRetryDelay,
  LEASE_MS,
  LEDGER_RENEWAL_MS,
  POLL_MS,
  receiptCutoff,
  REFUSED_RETRY_MS,
  RETRY_MS,
  validateLedgerCoverage,
  validateReplayWindow,
  visibleReceipt,
  WAIT_MS,
} from '../../capabilities/erasure/index.js';
import { Database } from '../database/index.js';
import {
  beginErasure,
  claimCommand,
  claimIdentityDeletion,
  claimLedgerEntry,
  confirmCommand,
  confirmIdentityDeletion,
  hashReceiptToken,
  issueReceiptToken,
  ledgerEntryStored,
  openCommands,
  postponeCommand,
  postponeLedgerEntry,
  readReceipt,
  removeExpiredErasures,
  replaceCommand,
  replayEntry,
  retryIdentityDeletion,
} from './persistence.js';

const nowMs = Clock.currentTimeMillis;
const nowDate = nowMs.pipe(Effect.map((time) => new Date(time)));

export const erasuresLayer = Layer.effect(
  Erasures,
  Effect.gen(function* () {
    const database = yield* Database;
    const identities = yield* IdentityDeletion;
    const commands = yield* ErasureCommands;
    const ledger = yield* ErasureLedger;

    const recordNext = Effect.gen(function* () {
      const at = yield* nowMs;
      const entry = yield* claimLedgerEntry(database, new Date(at), new Date(at + LEASE_MS));
      if (!entry) return 'idle' as const;
      const { profileId, startedAt } = entry;
      const stored = yield* ledger
        .record({ profileId, startedAt })
        .pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
      const finished = yield* nowMs;
      if (!stored) {
        yield* postponeLedgerEntry(database, profileId, new Date(finished + RETRY_MS));
        return 'failed' as const;
      }
      yield* ledgerEntryStored(
        database,
        entry,
        new Date(finished),
        new Date(finished + LEDGER_RENEWAL_MS)
      );
      return 'completed' as const;
    });

    const deleteNext = Effect.gen(function* () {
      const at = yield* nowDate;
      const claimed = yield* claimIdentityDeletion(database, at, new Date(at.getTime() + LEASE_MS));
      if (!claimed) return 'idle' as const;
      const { profileId, attempts } = claimed;
      const deleted = yield* identities
        .delete(profileId)
        .pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
      const finishedAt = yield* nowDate;
      const finished = finishedAt.getTime();
      if (deleted) {
        yield* confirmIdentityDeletion(database, profileId, finishedAt, fenceExpiry(finished));
        return 'completed' as const;
      }
      yield* retryIdentityDeletion(
        database,
        profileId,
        new Date(finished + identityRetryDelay(attempts))
      );
      return 'failed' as const;
    });

    const sendNext = Effect.gen(function* () {
      const at = yield* nowMs;
      const command = yield* claimCommand(database, new Date(at), new Date(at + LEASE_MS));
      if (!command) return 'idle' as const;
      const sent = yield* commands
        .send(command)
        .pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
      const delay = commandRetryDelay(sent, command.attempts);
      yield* postponeCommand(database, command.id, new Date((yield* nowMs) + delay));
      return sent ? ('completed' as const) : ('failed' as const);
    });

    return Erasures.of({
      request: Effect.fn('erasure.request')(function* (principal) {
        const auth = authorizeErasureRequest(principal);
        if (auth._tag === 'Rejected') return auth;
        const { token, hash } = issueReceiptToken();
        yield* beginErasure(database, auth.profileId, yield* nowDate, hash);
        return { _tag: 'Accepted', receiptToken: token } as const;
      }),
      identityDeleted: Effect.fn('erasure.identity-deleted')((profileId) =>
        nowDate.pipe(Effect.flatMap((at) => beginErasure(database, profileId, at)))
      ),
      receipt: Effect.fn('erasure.receipt')(function* (token) {
        const hash = hashReceiptToken(token);
        const receipt = hash === null ? null : yield* readReceipt(database, hash);
        return visibleReceipt(receipt, yield* nowDate);
      }),
      recordDue: Effect.fn('erasure.record-ledger-entries')(function* (isStopping = () => false) {
        const result = { completed: 0, failed: 0 };
        for (let count = 0; count < BATCH && result.failed === 0 && !isStopping(); count++) {
          const outcome = yield* recordNext;
          if (outcome === 'idle') break;
          result[outcome]++;
        }
        return result;
      }),
      deleteIdentities: Effect.fn('erasure.delete-identities')(function* (
        isStopping = () => false
      ) {
        const result = { completed: 0, failed: 0 };
        for (let count = 0; count < BATCH && !isStopping(); count++) {
          const outcome = yield* deleteNext;
          if (outcome === 'idle') break;
          result[outcome]++;
        }
        return result;
      }),
      sendDue: Effect.fn('erasure.send-commands')(function* (isStopping = () => false) {
        const result = { completed: 0, failed: 0 };
        for (let count = 0; count < BATCH && !isStopping(); count++) {
          const outcome = yield* sendNext;
          if (outcome === 'idle') break;
          result[outcome]++;
        }
        return result;
      }),
      removeExpired: Effect.fn('erasure.remove-expired')(() =>
        nowDate.pipe(Effect.flatMap((at) => removeExpiredErasures(database, at, receiptCutoff(at))))
      ),
    });
  })
);

export const erasureResultsLayer = Layer.effect(
  ErasureResults,
  Effect.gen(function* () {
    const database = yield* Database;
    return ErasureResults.of({
      confirmed: (confirmation) => confirmCommand(database, confirmation),
      refused: Effect.fn('erasure.command-refused')((commandId) =>
        nowMs.pipe(
          Effect.flatMap((at) =>
            replaceCommand(database, commandId, new Date(at + REFUSED_RETRY_MS))
          ),
          Effect.map((known) => (known ? ('applied' as const) : ('ignored' as const)))
        )
      ),
    });
  })
);

export const replayErasures = Effect.fn('erasure.replay')(function* (restoredTo: Date) {
  const database = yield* Database;
  const history = yield* ErasureLedgerHistory;
  const startedAt = yield* nowMs;
  const windowRefusal = validateReplayWindow(restoredTo, startedAt);
  if (windowRefusal) return windowRefusal;
  const { createdAt, entries } = yield* history.read();
  const coverageRefusal = validateLedgerCoverage(createdAt, restoredTo);
  if (coverageRefusal) return coverageRefusal;

  const erasures = deduplicateLedgerEntries(entries);
  for (const entry of erasures.values()) {
    const at = yield* nowMs;
    yield* replayEntry(database, entry, new Date(at), fenceExpiry(at));
  }

  const deadline = (yield* nowMs) + WAIT_MS;
  for (;;) {
    const open = yield* openCommands(database, [...erasures.keys()]);
    if (open === 0) return { _tag: 'Replayed', erasures: erasures.size } as const;
    if ((yield* nowMs) >= deadline)
      return { _tag: 'Unfinished', erasures: erasures.size, openCommands: open } as const;
    yield* Effect.sleep(POLL_MS);
  }
});
