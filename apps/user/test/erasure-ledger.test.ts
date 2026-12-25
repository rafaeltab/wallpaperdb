import {
  ERASURE_LEDGER_RETENTION_MS,
  ERASURE_LEDGER_STREAM,
  ERASURE_LEDGER_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { createNatsContainer, type StartedNatsContainer } from '@wallpaperdb/testcontainers';
import { Effect, Metric } from 'effect';
import { connect, type JetStreamManager, type NatsConnection } from 'nats';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type ErasureLedgerOptions,
  erasureLedgerHistoryLayer,
  erasureLedgerLayer,
} from '../src/adapters/erasure/ledger.js';
import {
  ErasureLedger,
  ErasureLedgerHistory,
  type LedgerEntry,
} from '../src/capabilities/erasure/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

/** Permissions are covered with the accounts that Asset renders, in the erasure roundtrip. */
describe('erasure ledger on NATS', drivenAdapterIntegrationTests, () => {
  let broker: StartedNatsContainer;
  let nats: NatsConnection;
  let manager: JetStreamManager;
  let options: ErasureLedgerOptions;
  const entry = (profileId: string): LedgerEntry => ({
    profileId,
    startedAt: new Date('2040-01-01T00:00:00.000Z'),
  });
  const record = (value: LedgerEntry, on = options) =>
    Effect.runPromise(
      ErasureLedger.use((ledger) => ledger.record(value)).pipe(
        Effect.provide(erasureLedgerLayer(on))
      )
    );
  const read = () =>
    Effect.runPromise(
      ErasureLedgerHistory.use((history) => history.read()).pipe(
        Effect.provide(erasureLedgerHistoryLayer(options))
      )
    );
  const retention = ERASURE_LEDGER_RETENTION_MS * 1_000_000;

  beforeAll(async () => {
    broker = await createNatsContainer();
    nats = await connect({ servers: broker.getConnectionUrl() });
    manager = await nats.jetstreamManager();
    options = { natsUrl: broker.getConnectionUrl(), user: 'user', password: 'password' };
  });
  beforeEach(async () => {
    await manager.streams.delete(ERASURE_LEDGER_STREAM).catch(() => undefined);
    await manager.streams.add({
      name: ERASURE_LEDGER_STREAM,
      subjects: [ERASURE_LEDGER_SUBJECT],
      max_age: retention,
    });
  });
  afterAll(async () => {
    await nats?.close();
    await broker?.stop();
  });

  it('returns every stored entry in order, repeated ones too', async () => {
    expect((await read()).entries).toEqual([]);
    const entries = ['first', 'second', 'first'].map(entry);
    for (const value of entries) await record(value);
    const { created } = await manager.streams.info(ERASURE_LEDGER_STREAM);
    expect(await read()).toEqual({ createdAt: new Date(created), entries });
  });

  it('stores nothing but the Profile ID and the start', async () => {
    await record(entry('owner'));
    const message = await manager.streams.getMessage(ERASURE_LEDGER_STREAM, { seq: 1 });
    expect(message.json()).toEqual({ profileId: 'owner', startedAt: '2040-01-01T00:00:00.000Z' });
    expect(message.subject).toBe(ERASURE_LEDGER_SUBJECT);
    expect(message.header.toString()).not.toContain('owner');
  });

  it('starts at the oldest entry that has not expired', async () => {
    for (const profileId of ['expired', 'kept']) await record(entry(profileId));
    await manager.streams.purge(ERASURE_LEDGER_STREAM, { seq: 2 });
    expect((await read()).entries).toEqual([entry('kept')]);
    await manager.streams.purge(ERASURE_LEDGER_STREAM);
    expect((await read()).entries).toEqual([]);
  });

  it('refuses a ledger that lost an entry', async () => {
    for (const profileId of ['first', 'lost', 'last']) await record(entry(profileId));
    await manager.streams.deleteMessage(ERASURE_LEDGER_STREAM, 2);
    await expect(read()).rejects.toMatchObject({ _tag: 'ErasureFailure' });
  });

  it('refuses a ledger that forgets entries too early', async () => {
    await manager.streams.update(ERASURE_LEDGER_STREAM, { max_age: retention - 1_000_000_000 });
    await expect(read()).rejects.toMatchObject({ cause: 'retention-too-short' });
  });

  it.each([
    'not JSON',
    JSON.stringify({ profileId: 'owner' }),
    JSON.stringify({ profileId: 'owner', startedAt: '2040-01-01T00:00:00.000Z', handle: 'ada' }),
  ])('refuses an unreadable entry without repeating it: %s', async (body) => {
    await nats.jetstream().publish(ERASURE_LEDGER_SUBJECT, body);
    await expect(read()).rejects.toMatchObject({ cause: 'unreadable-entry' });
  });

  it('fails without the stream', async () => {
    await manager.streams.delete(ERASURE_LEDGER_STREAM);
    await expect(record(entry('owner'))).rejects.toMatchObject({ _tag: 'ErasureFailure' });
    await expect(read()).rejects.toMatchObject({ _tag: 'ErasureFailure' });
  });

  it('reports an unreachable ledger as an unhealthy dependency', async () => {
    const snapshots = await Effect.runPromise(
      Effect.gen(function* () {
        yield* ErasureLedger.use((ledger) => ledger.record(entry('owner'))).pipe(Effect.flip);
        return yield* Metric.snapshot;
      }).pipe(Effect.provide(erasureLedgerLayer({ ...options, natsUrl: 'nats://127.0.0.1:1' })))
    );
    expect(snapshots).toContainEqual(
      expect.objectContaining({
        id: 'user.dependency.last_operation_healthy',
        attributes: { dependency: 'erasure-ledger' },
        state: expect.objectContaining({ value: 0 }),
      })
    );
  });
});
