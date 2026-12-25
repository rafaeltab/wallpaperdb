import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { DOMAIN_EVENT_RETENTION_MS } from '@wallpaperdb/events';
import { Effect, Layer, Logger, ManagedRuntime } from 'effect';
import { AckPolicy, nanos } from 'nats';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NatsProjectionConsumer, natsProjectionLayer } from '../src/adapters/events/index.js';
import { ProjectCatalogue, type ProjectionChange } from '../src/capabilities/projection/index.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

const timestamp = '2026-01-01T00:00:00.000Z';

function snapshotEvent(eventType: 'profile.created' | 'profile.updated', version: number) {
  return {
    eventId: `event-${version}`,
    eventType,
    timestamp,
    change:
      eventType === 'profile.created'
        ? { type: 'created' }
        : { type: 'biography-changed', before: '', after: 'A biography' },
    profile: {
      id: 'profile-1',
      displayName: 'Profile',
      handle: 'profile',
      claimGeneration: 1,
      biographyMarkdown: '',
      pictureAssetId: null,
      version,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  };
}
const created = snapshotEvent('profile.created', 1);
const updated = snapshotEvent('profile.updated', 2);
const deleted = {
  eventId: 'event-3',
  eventType: 'profile.deleted',
  timestamp,
  profile: { id: 'profile-1', version: 3 },
};
const everyChange = ['ProfilePublished 1', 'ProfilePublished 2', 'ProfileDeleted 3'];

describe('Profile event consumer', drivingAdapterIntegrationTests, () => {
  const Tester = createDefaultTesterBuilder()
    .with(DockerTesterBuilder)
    .with(NatsTesterBuilder)
    .build();
  const tester = new Tester().withNats((nats) => nats.withJetstream());
  const running: Array<ManagedRuntime.ManagedRuntime<NatsProjectionConsumer, unknown>> = [];
  const manager = async () => (await tester.nats.getConnection()).jetstreamManager();

  beforeAll(() => tester.setup());
  afterAll(() => tester.destroy());
  beforeEach(async () => {
    const { streams } = await manager();
    for (const [name, subject] of [
      ['WALLPAPER', 'wallpaper.>'],
      ['ASSET', 'asset.capabilities'],
      ['PROFILE', 'profile.>'],
    ])
      await streams.add({ name, subjects: [subject], max_age: nanos(DOMAIN_EVENT_RETENTION_MS) });
  });
  afterEach(async () => {
    await Promise.all(running.splice(0).map((runtime) => runtime.dispose()));
    const { streams } = await manager();
    for (const name of ['WALLPAPER', 'ASSET', 'PROFILE', 'GATEWAY_QUARANTINE'])
      await streams.delete(name);
  });

  async function start(projectionVersion: number) {
    const changes: string[] = [];
    const warnings: unknown[] = [];
    const project = ProjectCatalogue.of({
      record: (change: ProjectionChange) =>
        Effect.sync(() => {
          if (change._tag === 'ProfilePublished')
            changes.push(`ProfilePublished ${change.profile.version}`);
          if (change._tag === 'ProfileDeleted') changes.push(`ProfileDeleted ${change.version}`);
          return { _tag: 'Completed' };
        }),
    });
    const runtime = ManagedRuntime.make(
      natsProjectionLayer({
        url: tester.nats.config.endpoints.fromHost,
        projectionVersion,
      }).pipe(
        Layer.provide(Layer.succeed(ProjectCatalogue, project)),
        Layer.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === 'Warn') warnings.push(message);
            }),
          ])
        )
      )
    );
    running.push(runtime);
    await runtime.runPromise(NatsProjectionConsumer);
    return { changes, warnings };
  }
  async function publish(...events: ReadonlyArray<{ eventType: string }>) {
    const js = await tester.nats.getJsClient();
    for (const event of events) await js.publish(event.eventType, JSON.stringify(event));
  }
  async function profileConsumers() {
    const names: string[] = [];
    for await (const { name } of (await manager()).consumers.list('PROFILE')) names.push(name);
    return names.sort();
  }

  it('receives created, updated and deleted Profiles through one versioned consumer', async () => {
    const { changes, warnings } = await start(1);
    await publish(created, updated, deleted);
    await expect.poll(() => changes, { timeout: 10_000 }).toEqual(everyChange);
    expect(await profileConsumers()).toEqual(['gateway-profiles-v1']);
    expect(warnings).toEqual([]);
  });

  it('gives deployments with different versions every event', async () => {
    const first = await start(1);
    const second = await start(2);
    await publish(created, updated, deleted);
    await expect.poll(() => first.changes, { timeout: 10_000 }).toEqual(everyChange);
    await expect.poll(() => second.changes, { timeout: 10_000 }).toEqual(everyChange);
    expect(await profileConsumers()).toEqual(['gateway-profiles-v1', 'gateway-profiles-v2']);
  });

  it('receives events the previous consumers left behind, and reports those consumers', async () => {
    const { consumers } = await manager();
    for (const [durable_name, filter_subject] of [
      ['gateway-profile-created', 'profile.created'],
      ['gateway-profile-updated', 'profile.updated'],
      ['another-service', 'profile.updated'],
    ])
      await consumers.add('PROFILE', {
        durable_name,
        filter_subject,
        ack_policy: AckPolicy.Explicit,
      });
    await publish(created, updated, deleted);
    const js = await tester.nats.getJsClient();
    const handled = await (await js.consumers.get('PROFILE', 'gateway-profile-created')).next();
    expect(await handled?.ackAck()).toBe(true);

    const { changes, warnings } = await start(1);

    await expect.poll(() => changes, { timeout: 10_000 }).toEqual(everyChange);
    expect(warnings).toEqual([
      [
        expect.stringContaining('Delete them once no running Gateway uses them'),
        {
          stream: 'PROFILE',
          consumers: expect.arrayContaining([
            { name: 'gateway-profile-created', pending: 0 },
            { name: 'gateway-profile-updated', pending: 1 },
          ]),
        },
      ],
    ]);
    expect(await profileConsumers()).toEqual([
      'another-service',
      'gateway-profile-created',
      'gateway-profile-updated',
      'gateway-profiles-v1',
    ]);
  });
});
