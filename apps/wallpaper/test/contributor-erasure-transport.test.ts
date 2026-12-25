import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_STREAM,
  ERASE_CONTRIBUTOR_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { NatsConnection } from 'nats';
import { describe, expect, it, vi } from 'vitest';
import { contributorErasureLayer } from '../src/adapters/contributor-erasure/index.js';
import { WorkflowDelivery } from '../src/capabilities/creation/index.js';
import {
  Deletion,
  DeletionFailure,
  DeletionStore,
  ErasureHealth,
  type EraseContributor,
} from '../src/capabilities/deletion/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const unexpected = () => Effect.die('Unexpected workflow operation');
const unavailable = () =>
  Effect.fail(new DeletionFailure({ operation: 'fence-contributor', cause: 'unavailable' }));
const maxAttempts = 3;

type Outcome = 'erased' | 'conflict' | 'unavailable';
async function runTransport({
  outcomes = [],
  results = [],
  failedPublishes = 0,
}: {
  outcomes?: Outcome[];
  results?: { commandId: string }[];
  failedPublishes?: number;
}) {
  const steps: unknown[] = [];
  const commands: EraseContributor[] = [];
  let deliveryCount = 0;
  let settled = outcomes.length === 0;
  const pending = [...results];
  const event = {
    specversion: '1.0',
    id: 'event-1',
    source: 'https://wallpaperdb/user',
    type: ERASE_CONTRIBUTOR_SUBJECT,
    time: '2026-12-24T00:00:00.000Z',
    datacontenttype: 'application/json',
    data: { commandId: 'command-1', contributorId: 'contributor-1' },
  };
  const next = async () => {
    if (settled) return null;
    deliveryCount++;
    return {
      subject: ERASE_CONTRIBUTOR_SUBJECT,
      seq: 7,
      data: new TextEncoder().encode(JSON.stringify(event)),
      // nats.js counts the first delivery in both.
      info: { deliveryCount, redeliveryCount: deliveryCount, consumer: 'commands_wallpaper' },
      working: () => {},
      ack: () => {
        settled = true;
        steps.push('ack');
      },
      nak: (delay: number) => void steps.push({ nak: delay }),
    };
  };
  const connectToBroker = vi.fn(async () => ({
    jetstream: () => ({
      consumers: { get: async () => ({ next }) },
      publish: async (subject: string, body: string) => {
        if (failedPublishes-- > 0) {
          steps.push('publish failed');
          throw new Error('Injected publish failure');
        }
        steps.push({ subject, commandId: JSON.parse(body).data.commandId });
      },
    }),
    drain: async () => {},
    close: async () => {},
    isClosed: () => false,
  }));
  const runtime = ManagedRuntime.make(
    contributorErasureLayer(
      {
        natsUrl: 'nats://controlled.test:4222',
        contributorErasure: { credential: { user: 'test', password: 'test' } },
        maxAttempts,
        retryDelayMs: 1,
        pollMs: 1,
        shutdownTimeoutMs: 1000,
      },
      connectToBroker as unknown as () => Promise<NatsConnection>
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Deletion, {
            deleteWallpaper: unexpected,
            eraseContributor: (command) => {
              commands.push(command);
              const outcome = outcomes[commands.length - 1];
              if (outcome === 'unavailable') return unavailable();
              return outcome ? Effect.succeed(outcome) : Effect.die('Unexpected erasure attempt');
            },
            deletedAssets: unexpected,
            removeExpiredErasures: () => Effect.void,
          }),
          Layer.succeed(DeletionStore, {
            remove: unexpected,
            fence: unexpected,
            removeNext: unexpected,
            complete: unexpected,
            deletedAssets: unexpected,
            removeExpired: unexpected,
            claimResult: (now, leasedUntil) =>
              Effect.sync(() => {
                const result = pending[0];
                return result
                  ? {
                      ...result,
                      deletedWallpapers: 2,
                      completedAt: now,
                      leasedUntil,
                      occurrence: { id: 'event-1', source: 'https://wallpaperdb/user' },
                    }
                  : null;
              }),
            resultSent: ({ commandId }) =>
              Effect.sync(() => {
                pending.shift();
                steps.push(`sent ${commandId}`);
              }),
          }),
          Layer.succeed(WorkflowDelivery, {
            claim: unexpected,
            alerts: unexpected,
            complete: unexpected,
            failed: unexpected,
            alerted: unexpected,
            retainedConfirmation: unexpected,
            confirmationRecovered: unexpected,
            recover: unexpected,
            quarantine: (_id, payload, reason) =>
              Effect.sync(() => void steps.push({ payload: JSON.parse(payload), reason })),
          })
        )
      )
    )
  );
  await runtime.runPromise(ErasureHealth);
  return { steps, commands, [Symbol.asyncDispose]: () => runtime.dispose() };
}
const reference = { stream: CONTRIBUTOR_ERASURE_STREAM, sequence: 7 };

describe('contributor erasure transport', drivingAdapterUnitTests, () => {
  it('passes the command on and acknowledges it once the contributor is erased', async () => {
    await using transport = await runTransport({ outcomes: ['erased'] });
    await expect.poll(() => transport.steps).toEqual(['ack']);
    expect(transport.commands).toEqual([
      {
        commandId: 'command-1',
        contributorId: 'contributor-1',
        occurrence: { id: 'event-1', source: 'https://wallpaperdb/user' },
      },
    ]);
  });

  it('retries a failed erasure with a growing delay', async () => {
    await using transport = await runTransport({
      outcomes: ['unavailable', 'unavailable', 'erased'],
    });
    await expect.poll(() => transport.steps).toEqual([{ nak: 1 }, { nak: 2 }, 'ack']);
  });

  it('quarantines a reference to the command after every attempt failed', async () => {
    await using transport = await runTransport({
      outcomes: Array.from({ length: maxAttempts }, () => 'unavailable' as const),
    });
    await expect
      .poll(() => transport.steps)
      .toEqual([
        { nak: 1 },
        { nak: 2 },
        { nak: 4 },
        { payload: reference, reason: 'exhausted-erasure' },
        'ack',
      ]);
  });

  it('quarantines a command ID that another contributor already used', async () => {
    await using transport = await runTransport({ outcomes: ['conflict'] });
    await expect
      .poll(() => transport.steps)
      .toEqual([{ payload: reference, reason: 'invalid-erasure' }, 'ack']);
  });

  it('records a result as sent only after the broker stored it', async () => {
    await using transport = await runTransport({
      results: [{ commandId: 'command-1' }],
      failedPublishes: 1,
    });
    await expect
      .poll(() => transport.steps)
      .toEqual([
        'publish failed',
        { subject: CONTRIBUTOR_ERASED_SUBJECT, commandId: 'command-1' },
        'sent command-1',
      ]);
  });
});
