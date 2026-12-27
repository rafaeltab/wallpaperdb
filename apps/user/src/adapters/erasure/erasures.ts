import { Clock, Effect, Layer, Option } from 'effect';
import {
  authenticationRequired,
  ErasureCommands,
  ErasureFailure,
  ErasureLedger,
  ErasureLedgerHistory,
  Erasures,
  IdentityDeletion,
  type LedgerEntry,
  type ReplayOutcome,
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

const DAY_MS = 86_400_000;
/** Outlasts the session tokens of a deleted identity. */
const FENCE_MS = 14 * DAY_MS;
/** Counts from completion, so an unfinished receipt stays until its erasure is done. */
const RECEIPT_MS = 14 * DAY_MS;
/** An entry lives for 21 days. The last day is left for a replay that is still running. */
const MAX_RESTORE_AGE_MS = 20 * DAY_MS;
/** Far below the 21 days that an entry lives, so an open erasure never leaves the ledger. */
const LEDGER_RENEWAL_MS = DAY_MS;
const LEASE_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
/** A stored command normally gets its answer within seconds. */
const FIRST_REPEAT_MS = 60_000;
/** Low enough that a stream with a 7-day limit always holds the command, and high enough that a long
 * outage doesn't fill it. */
const MAX_REPEAT_MS = 6 * 3_600_000;
const RETRY_MS = 30_000;
/** A refusal lasts until an operator changes the owner's configuration. */
const REFUSED_RETRY_MS = 3_600_000;
const POLL_MS = 1_000;
const WAIT_MS = 600_000;
const BATCH = 100;

const nowMs = Clock.currentTimeMillis;
const nowDate = nowMs.pipe(Effect.map((time) => new Date(time)));
const receiptCutoff = (at: Date) => new Date(at.getTime() - RECEIPT_MS);
const missingPort = (operation: string) =>
  Effect.fail(new ErasureFailure({ operation, cause: 'unconfigured' }));

export const erasuresLayer = Layer.effect(
  Erasures,
  Effect.gen(function* () {
    const database = yield* Database;
    const identities = Option.getOrUndefined(yield* Effect.serviceOption(IdentityDeletion));
    const commands = Option.getOrUndefined(yield* Effect.serviceOption(ErasureCommands));
    const ledger = Option.getOrUndefined(yield* Effect.serviceOption(ErasureLedger));
    const history = Option.getOrUndefined(yield* Effect.serviceOption(ErasureLedgerHistory));

    const recordNext = (erasureLedger: ErasureLedger) =>
      Effect.gen(function* () {
        const at = yield* nowMs;
        const entry = yield* claimLedgerEntry(database, new Date(at), new Date(at + LEASE_MS));
        if (!entry) return 'idle' as const;
        const { profileId, startedAt } = entry;
        const stored = yield* erasureLedger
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

    const deleteNext = (identityDeletion: IdentityDeletion) =>
      Effect.gen(function* () {
        const at = yield* nowDate;
        const claimed = yield* claimIdentityDeletion(
          database,
          at,
          new Date(at.getTime() + LEASE_MS)
        );
        if (!claimed) return 'idle' as const;
        const { profileId, attempts } = claimed;
        const deleted = yield* identityDeletion
          .delete(profileId)
          .pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
        const finishedAt = yield* nowDate;
        const finished = finishedAt.getTime();
        if (deleted) {
          yield* confirmIdentityDeletion(
            database,
            profileId,
            finishedAt,
            new Date(finished + FENCE_MS)
          );
          return 'completed' as const;
        }
        const delay = Math.min(MAX_RETRY_MS, 1_000 * 2 ** Math.min(attempts, 12));
        yield* retryIdentityDeletion(database, profileId, new Date(finished + delay));
        return 'failed' as const;
      });

    const sendNext = (erasureCommands: ErasureCommands) =>
      Effect.gen(function* () {
        const at = yield* nowMs;
        const command = yield* claimCommand(database, new Date(at), new Date(at + LEASE_MS));
        if (!command) return 'idle' as const;
        const sent = yield* erasureCommands
          .send(command)
          .pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
        const delay = sent
          ? Math.min(MAX_REPEAT_MS, FIRST_REPEAT_MS * 2 ** Math.min(command.attempts, 12))
          : RETRY_MS;
        yield* postponeCommand(database, command.id, new Date((yield* nowMs) + delay));
        return sent ? ('completed' as const) : ('failed' as const);
      });

    return Erasures.of({
      request: Effect.fn('erasure.request')(function* (principal) {
        if (!principal.profileId)
          return {
            _tag: 'Rejected',
            reason: 'unauthorized',
            message: authenticationRequired,
          } as const;
        const { token, hash } = issueReceiptToken();
        yield* beginErasure(database, principal.profileId, yield* nowDate, hash);
        return { _tag: 'Accepted', receiptToken: token } as const;
      }),
      identityDeleted: Effect.fn('erasure.identity-deleted')((profileId) =>
        nowDate.pipe(Effect.flatMap((at) => beginErasure(database, profileId, at)))
      ),
      receipt: Effect.fn('erasure.receipt')(function* (token) {
        const hash = hashReceiptToken(token);
        const receipt = hash === null ? null : yield* readReceipt(database, hash);
        const cutoff = receiptCutoff(yield* nowDate);
        return receipt?.completedAt && receipt.completedAt <= cutoff ? null : receipt;
      }),
      recordDue: Effect.fn('erasure.record-ledger-entries')(function* (isStopping = () => false) {
        if (!ledger) return yield* missingPort('record-entry');
        const result = { completed: 0, failed: 0 };
        for (let count = 0; count < BATCH && result.failed === 0 && !isStopping(); count++) {
          const outcome = yield* recordNext(ledger);
          if (outcome === 'idle') break;
          result[outcome]++;
        }
        return result;
      }),
      deleteIdentities: Effect.fn('erasure.delete-identities')(function* (
        isStopping = () => false
      ) {
        if (!identities) return yield* missingPort('delete-identity');
        const result = { completed: 0, failed: 0 };
        for (let count = 0; count < BATCH && !isStopping(); count++) {
          const outcome = yield* deleteNext(identities);
          if (outcome === 'idle') break;
          result[outcome]++;
        }
        return result;
      }),
      sendDue: Effect.fn('erasure.send-commands')(function* (isStopping = () => false) {
        if (!commands) return yield* missingPort('send-command');
        const result = { completed: 0, failed: 0 };
        for (let count = 0; count < BATCH && !isStopping(); count++) {
          const outcome = yield* sendNext(commands);
          if (outcome === 'idle') break;
          result[outcome]++;
        }
        return result;
      }),
      confirmed: (confirmation) => confirmCommand(database, confirmation),
      refused: Effect.fn('erasure.command-refused')((commandId) =>
        nowMs.pipe(
          Effect.flatMap((at) =>
            replaceCommand(database, commandId, new Date(at + REFUSED_RETRY_MS))
          ),
          Effect.map((known) => (known ? ('applied' as const) : ('ignored' as const)))
        )
      ),
      removeExpired: Effect.fn('erasure.remove-expired')(() =>
        nowDate.pipe(Effect.flatMap((at) => removeExpiredErasures(database, at, receiptCutoff(at))))
      ),
      replay: Effect.fn('erasure.replay')(function* (restoredTo) {
        if (!history) return yield* missingPort('read-ledger');
        const startedAt = yield* nowMs;
        const refused = (reason: Extract<ReplayOutcome, { _tag: 'Refused' }>['reason']) =>
          ({ _tag: 'Refused', reason }) as const;
        if (restoredTo.getTime() > startedAt) return refused('restored-to-future');
        if (restoredTo.getTime() < startedAt - MAX_RESTORE_AGE_MS)
          return refused('restored-too-far-back');
        const { createdAt, entries } = yield* history.read();
        if (createdAt > restoredTo) return refused('ledger-too-new');

        const erasures = new Map<string, LedgerEntry>();
        for (const entry of entries) erasures.set(entry.profileId, entry);
        for (const entry of erasures.values()) {
          const at = yield* nowMs;
          yield* replayEntry(database, entry, new Date(at), new Date(at + FENCE_MS));
        }

        const deadline = (yield* nowMs) + WAIT_MS;
        for (;;) {
          const open = yield* openCommands(database, [...erasures.keys()]);
          if (open === 0) return { _tag: 'Replayed', erasures: erasures.size } as const;
          if ((yield* nowMs) >= deadline)
            return { _tag: 'Unfinished', erasures: erasures.size, openCommands: open } as const;
          yield* Effect.sleep(POLL_MS);
        }
      }),
    });
  })
);
