import { DOMAIN_EVENT_RETENTION_MS } from '@wallpaperdb/events';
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

function describeChange(change: ProjectionChange) {
  if (change._tag === 'ProfilePublished') return `ProfilePublished ${change.profile.version}`;
  if (change._tag === 'ProfileDeleted') return `ProfileDeleted ${change.version}`;
  return change._tag;
}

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
    const project = gatewayDsl.nats.controlledProjection();
    const warnings: unknown[] = [];
    await broker.startConsumer(project, { projectionVersion, captureWarnings: warnings });
    return {
      warnings,
      async expectEveryChange() {
        await project.waitForChanges(everyChange.length);
        expect(project.changes.map(describeChange)).toEqual(everyChange);
      },
    };
  }

  async function publish(...events: ReadonlyArray<{ eventType: string }>) {
    for (const event of events) await broker.publish(event.eventType, event);
  }

  it('receives created, updated and deleted Profiles through one versioned consumer', async () => {
    const { expectEveryChange, warnings } = await start(1);
    await publish(created, updated, deleted);
    await expectEveryChange();
    expect(await broker.listConsumers('PROFILE')).toEqual(['gateway-profiles-v1']);
    expect(warnings).toEqual([]);
  });

  it('gives deployments with different versions every event', async () => {
    const first = await start(1);
    const second = await start(2);
    await publish(created, updated, deleted);
    await first.expectEveryChange();
    await second.expectEveryChange();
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

    const { expectEveryChange, warnings } = await start(1);

    await expectEveryChange();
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
