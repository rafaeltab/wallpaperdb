import { describe, expect, it } from 'vitest';
import { ProjectionUnavailable } from '../src/capabilities/projection/index.js';
import { DEFAULT_TIMESTAMP } from './dsl/domain/catalogue.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

const deleted = {
  eventId: 'event-1',
  eventType: 'profile.deleted',
  timestamp: DEFAULT_TIMESTAMP,
  profile: { id: 'profile-1', version: 3 },
};

describe('Profile deletion event', drivingAdapterUnitTests, () => {
  it('becomes a deletion with the Profile identity and version', async () => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver('profile.deleted', deleted);

    events.expectCompleted(decision);
    expect(events.projectedChanges).toEqual([
      {
        _tag: 'ProfileDeleted',
        profileId: 'profile-1',
        version: 3,
        occurrence: { source: 'wallpaperdb/profile', id: 'event-1', occurredAt: DEFAULT_TIMESTAMP },
      },
    ]);
  });

  it.each([
    ['without a version', 'profile.deleted', { ...deleted, profile: { id: 'profile-1' } }],
    [
      'with Profile details',
      'profile.deleted',
      { ...deleted, profile: { ...deleted.profile, handle: 'handle' } },
    ],
    ['of an unknown type', 'profile.renamed', { ...deleted, eventType: 'profile.renamed' }],
  ])('is rejected %s', async (_name, subject, event) => {
    const events = gatewayDsl.projection.eventDelivery();

    const decision = await events.deliver(subject, event);

    events.expectInvalid(decision);
    events.expectNoChanges();
  });

  it.each([
    { attempt: 5, decision: 'Retry' as const },
    { attempt: 2879, decision: 'Retry' as const },
    { attempt: 2880, decision: 'Exhausted' as const },
  ])(
    'results in $decision at delivery $attempt while the catalogue is unavailable',
    async ({ attempt, decision }) => {
      const events = gatewayDsl.projection.eventDelivery({
        outcome: new ProjectionUnavailable({ cause: 'controlled outage' }),
      });

      const outcome = await events.deliver('profile.deleted', deleted, { attempt });

      events.expectDecision(outcome, { _tag: decision });
    }
  );

  it('keeps the Profile ID out of the logs of a failed delivery', async () => {
    const events = gatewayDsl.projection.eventDelivery({
      outcome: new ProjectionUnavailable({ cause: 'controlled outage' }),
      captureLogs: true,
    });

    await events.deliver('profile.deleted', deleted);

    expect(events.loggedLines).toHaveLength(1);
    expect(events.loggedLines[0]).toContain('event-1');
    expect(events.loggedLines[0]).not.toContain('profile-1');
  });
});
