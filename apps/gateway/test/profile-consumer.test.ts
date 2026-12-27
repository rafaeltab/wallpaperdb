import { DOMAIN_EVENT_RETENTION_MS } from '@wallpaperdb/events';
import { Effect } from 'effect';
import { AckPolicy, nanos } from 'nats';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../src/capabilities/projection/index.js';
import { buildProfile, DEFAULT_TIMESTAMP } from './dsl/domain/catalogue.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterIntegrationTests } from './tags.js';

function snapshotEvent(eventType: 'profile.created' | 'profile.updated', version: number) {
  return {
    eventId: `event-${version}`,
    eventType,
    timestamp: DEFAULT_TIMESTAMP,
    change:
      eventType === 'profile.created'
        ? { type: 'created' }
        : { type: 'biography-changed', before: '', after: 'A biography' },
    profile: buildProfile('profile-1', 'profile', { displayName: 'Profile', version }),
  };
}

const created = snapshotEvent('profile.created', 1);
const updated = snapshotEvent('profile.updated', 2);
const deleted = {
  eventId: 'event-3',
  eventType: 'profile.deleted',
  timestamp: DEFAULT_TIMESTAMP,
  profile: { id: 'profile-1', version: 3 },
};
const everyChange = ['ProfilePublished 1', 'ProfilePublished 2', 'ProfileDeleted 3'];

describe('Profile event consumer', drivingAdapterIntegrationTests, () => {
  const broker = gatewayDsl.nats.broker({ defaultStreams: false });

  beforeAll(() => broker.setup());
  afterAll(() => broker.destroy());
  beforeEach(async () => {
    const { streams } = await broker.manager();
    for (const [name, subject] of [
      ['WALLPAPER', 'wallpaper.>'],
      ['ASSET', 'asset.capabilities'],
      ['PROFILE', 'profile.>'],
    ]) {
      await streams.add({ name, subjects: [subject], max_age: nanos(DOMAIN_EVENT_RETENTION_MS) });
    }
  });
  afterEach(async () => {
    await broker.stopAllConsumers();
    const { streams } = await broker.manager();
    for (const name of ['WALLPAPER', 'ASSET', 'PROFILE', 'GATEWAY_QUARANTINE']) {
      await streams.delete(name);
    }
  });

  async function start(projectionVersion: number) {
    const changes: string[] = [];
    const warnings: unknown[] = [];
    await broker.startConsumer(
      {
        record: (change: ProjectionChange) =>
          Effect.sync(() => {
            if (change._tag === 'ProfilePublished') {
              changes.push(`ProfilePublished ${change.profile.version}`);
            }
            if (change._tag === 'ProfileDeleted') {
              changes.push(`ProfileDeleted ${change.version}`);
            }
            return { _tag: 'Completed' };
          }),
      },
      { projectionVersion, captureWarnings: warnings }
    );
    return { changes, warnings };
  }

  async function publish(...events: ReadonlyArray<{ eventType: string }>) {
    for (const event of events) await broker.publish(event.eventType, event);
  }

  it('receives created, updated and deleted Profiles through one versioned consumer', async () => {
    const { changes, warnings } = await start(1);
    await publish(created, updated, deleted);
    await expect.poll(() => changes, { timeout: 10_000 }).toEqual(everyChange);
    expect(await broker.listConsumers('PROFILE')).toEqual(['gateway-profiles-v1']);
    expect(warnings).toEqual([]);
  });

  it('gives deployments with different versions every event', async () => {
    const first = await start(1);
    const second = await start(2);
    await publish(created, updated, deleted);
    await expect.poll(() => first.changes, { timeout: 10_000 }).toEqual(everyChange);
    await expect.poll(() => second.changes, { timeout: 10_000 }).toEqual(everyChange);
    expect(await broker.listConsumers('PROFILE')).toEqual([
      'gateway-profiles-v1',
      'gateway-profiles-v2',
    ]);
  });

  it('receives events the previous consumers left behind, and reports those consumers', async () => {
    const { consumers } = await broker.manager();
    for (const [durable_name, filter_subject] of [
      ['gateway-profile-created', 'profile.created'],
      ['gateway-profile-updated', 'profile.updated'],
      ['another-service', 'profile.updated'],
    ]) {
      await consumers.add('PROFILE', {
        durable_name,
        filter_subject,
        ack_policy: AckPolicy.Explicit,
      });
    }
    await publish(created, updated, deleted);
    const js = await broker.js();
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
    expect(await broker.listConsumers('PROFILE')).toEqual([
      'another-service',
      'gateway-profile-created',
      'gateway-profile-updated',
      'gateway-profiles-v1',
    ]);
  });
});
