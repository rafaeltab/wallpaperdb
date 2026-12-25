import {
  ERASURE_LEDGER_RETENTION_MS,
  ERASURE_LEDGER_STREAM,
  ERASURE_LEDGER_SUBJECT,
  ERASURE_LEDGER_USER_INBOX,
  type ErasureLedgerEntry,
  ErasureLedgerEntrySchema,
} from '@wallpaperdb/events/schemas';
import { Effect, Layer } from 'effect';
import { connect, type JetStreamManager, type NatsConnection } from 'nats';
import {
  ErasureFailure,
  ErasureLedger,
  ErasureLedgerHistory,
  type LedgerEntry,
} from '../../capabilities/erasure/index.js';
import { monitorDependency } from '../observations/index.js';

export interface ErasureLedgerOptions {
  readonly natsUrl: string;
  readonly user: string;
  readonly password: string;
}

const TIMEOUT_MS = 2_000;
/** The stream's age limit is in nanoseconds. */
const RETENTION_NS = ERASURE_LEDGER_RETENTION_MS * 1_000_000;

const fail = (cause: string) => new ErasureFailure({ operation: 'read-ledger', cause });

/** Entries are rare, so each operation has a connection of its own and an outage leaves nothing
 * to repair. */
function withConnection<A>(
  operation: string,
  options: ErasureLedgerOptions,
  use: (connection: NatsConnection) => Promise<A>
) {
  const attempt = <B>(run: () => Promise<B>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        cause instanceof ErasureFailure ? cause : new ErasureFailure({ operation, cause }),
    });
  const { protocol, host } = new URL(options.natsUrl);
  return Effect.acquireUseRelease(
    attempt(() =>
      connect({
        servers: `${protocol}//${host}`,
        user: options.user,
        pass: options.password,
        inboxPrefix: ERASURE_LEDGER_USER_INBOX,
        name: 'user-erasure-ledger',
        timeout: TIMEOUT_MS,
        reconnect: false,
        ...(protocol === 'tls:' ? { tls: {} } : {}),
      })
    ),
    (connection) => attempt(() => use(connection)),
    (connection) => Effect.promise(() => connection.close())
  ).pipe(
    Effect.tapError((error) =>
      Effect.logError('Erasure ledger unavailable', { operation, cause: error.cause })
    ),
    Effect.withSpan(`erasure.ledger.${operation}`),
    monitorDependency('erasure-ledger')
  );
}

function decode(bytes: Uint8Array): LedgerEntry {
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
  } catch {
    throw fail('unreadable-entry');
  }
  // The issues of a failed parse can contain the Profile ID.
  const parsed = ErasureLedgerEntrySchema.safeParse(input);
  if (!parsed.success) throw fail('unreadable-entry');
  return { profileId: parsed.data.profileId, startedAt: new Date(parsed.data.startedAt) };
}

async function readAll(manager: JetStreamManager) {
  const { created, config, state } = await manager.streams.info(ERASURE_LEDGER_STREAM);
  if (config.max_age !== 0 && config.max_age < RETENTION_NS) throw fail('retention-too-short');
  const entries: LedgerEntry[] = [];
  // Entries expire from the front only, so a gap means that an entry was lost and must fail.
  for (let seq = state.first_seq; state.messages > 0 && seq <= state.last_seq; seq++)
    entries.push(decode((await manager.streams.getMessage(ERASURE_LEDGER_STREAM, { seq })).data));
  return { createdAt: new Date(created), entries };
}

export const erasureLedgerLayer = (options: ErasureLedgerOptions) =>
  Layer.succeed(ErasureLedger, {
    record: ({ profileId, startedAt }) =>
      withConnection('record-entry', options, async (connection) => {
        const entry: ErasureLedgerEntry = { profileId, startedAt: startedAt.toISOString() };
        // A repeated entry must be stored again, so there is no message ID to recognize it by.
        await connection.jetstream().publish(ERASURE_LEDGER_SUBJECT, JSON.stringify(entry), {
          expect: { streamName: ERASURE_LEDGER_STREAM },
          timeout: TIMEOUT_MS,
        });
      }),
  });

export const erasureLedgerHistoryLayer = (options: ErasureLedgerOptions) =>
  Layer.succeed(ErasureLedgerHistory, {
    read: () =>
      withConnection('read-ledger', options, async (connection) =>
        readAll(await connection.jetstreamManager({ checkAPI: false, timeout: TIMEOUT_MS }))
      ),
  });
