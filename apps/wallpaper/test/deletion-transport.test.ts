import { Effect, Layer, ManagedRuntime } from 'effect';
import type { NatsConnection } from 'nats';
import { describe, expect, it, vi } from 'vitest';
import { assetWorkflowLayer } from '../src/adapters/asset-workflow/index.js';
import {
  Creation,
  WorkflowDelivery,
  WorkflowHealth,
  type WorkflowDeliveryPort,
} from '../src/capabilities/creation/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const unexpected = () => Effect.die('Unexpected workflow operation');

async function runWorkflow(
  delivery: Partial<WorkflowDeliveryPort>,
  creation: Partial<Creation['Service']> = {},
  messages: { data: Uint8Array; ack: () => void }[] = []
) {
  const published: { connection: string; subject: string }[] = [];
  const connectToBroker = vi.fn(async ({ name = '' }: { name?: string } = {}) => ({
    jetstream: () => ({
      consumers: {
        get: async () => ({
          next: async () => {
            const message = messages.shift();
            return message
              ? {
                  ...message,
                  subject: 'asset.results.wallpaper',
                  info: { redeliveryCount: 0, deliveryCount: 1, consumer: 'results_wallpaper' },
                }
              : null;
          },
        }),
      },
      publish: async (subject: string) => {
        published.push({ connection: name, subject });
        return { stream: 'STREAM', seq: published.length, duplicate: false };
      },
    }),
    drain: async () => {},
    close: async () => {},
    isClosed: () => false,
  }));
  const runtime = ManagedRuntime.make(
    assetWorkflowLayer(
      {
        natsUrl: 'nats://controlled.test:4222',
        ownerNamespace: 'authors',
        credential: { user: 'test', password: 'test' },
        identityProviders: [],
        operatorNotification: { url: 'https://controlled.test/events', token: 'test' },
        maxAttempts: 3,
        retryDelayMs: 1,
        pollMs: 5,
        shutdownTimeoutMs: 1000,
      },
      connectToBroker as unknown as () => Promise<NatsConnection>
    ).pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(Creation, {
            listPublished: unexpected,
            list: unexpected,
            begin: unexpected,
            get: unexpected,
            expectSource: unexpected,
            assetResult: unexpected,
            sourceAccepted: unexpected,
            ...creation,
          }),
          Layer.succeed(WorkflowDelivery, {
            claim: () => Effect.succeed([]),
            alerts: () => Effect.succeed([]),
            complete: unexpected,
            failed: unexpected,
            alerted: unexpected,
            retainedConfirmation: unexpected,
            confirmationRecovered: unexpected,
            quarantine: unexpected,
            recover: unexpected,
            ...delivery,
          })
        )
      )
    )
  );
  await runtime.runPromise(WorkflowHealth);
  return { published, [Symbol.asyncDispose]: () => runtime.dispose() };
}

describe('deletion transport', drivingAdapterUnitTests, () => {
  it('commands Asset over the protected account and announces over the public one', async () => {
    const outgoing = ['asset-delete', 'deletion'].map((destination) => ({
      id: destination,
      wallpaperId: 'wallpaper-1',
      destination,
      event: {},
      leaseId: destination,
      attempts: 0,
    }));
    const completed: string[] = [];
    await using workflow = await runWorkflow({
      claim: () => Effect.sync(() => outgoing.splice(0)),
      complete: ({ id }) => Effect.sync(() => void completed.push(id)),
    });
    await expect.poll(() => completed).toEqual(['asset-delete', 'deletion']);
    expect(workflow.published).toEqual([
      { connection: 'wallpaper-asset-workflow', subject: 'asset.commands.wallpaper.delete' },
      { connection: 'wallpaper-publication', subject: 'wallpaper.deleted' },
    ]);
  });

  it('quarantines a refused Asset deletion for an operator before acknowledging it', async () => {
    const steps: unknown[] = [];
    const refusal = {
      specversion: '1.0',
      id: 'refusal',
      source: 'https://wallpaperdb/asset',
      type: 'asset.command.result',
      time: '2026-12-24T00:00:00.000Z',
      datacontenttype: 'application/json',
      causationsource: 'https://wallpaperdb/wallpaper',
      causationid: 'asset-delete:wallpaper-1',
      data: {
        commandId: 'delete:wallpaper-1',
        applicationReference: 'wallpaper-1',
        outcome: 'rejected',
        assetId: null,
        reason: 'unavailable-asset',
      },
    };
    await using _workflow = await runWorkflow(
      {
        quarantine: (_id, payload, reason, target) =>
          Effect.sync(() => void steps.push({ payload: JSON.parse(payload), reason, target })),
      },
      { assetResult: () => Effect.succeed('requires-attention') },
      [
        {
          data: new TextEncoder().encode(JSON.stringify(refusal)),
          ack: () => void steps.push('acknowledged'),
        },
      ]
    );
    await expect
      .poll(() => steps)
      .toEqual([
        {
          payload: refusal,
          reason: 'rejected-deletion',
          target: { kind: 'wallpaper', id: 'wallpaper-1' },
        },
        'acknowledged',
      ]);
  });
});
