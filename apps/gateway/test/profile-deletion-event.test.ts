import { Effect, Logger } from 'effect';
import { describe, expect, it } from 'vitest';
import { deliverProjection } from '../src/adapters/events/index.js';
import {
  ProjectCatalogue,
  ProjectionUnavailable,
  type ProjectionChange,
} from '../src/capabilities/projection/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const deleted = {
  eventId: 'event-1',
  eventType: 'profile.deleted',
  timestamp,
  profile: { id: 'profile-1', version: 3 },
};

async function deliver(subject: string, event: object) {
  const changes: ProjectionChange[] = [];
  const decision = await Effect.runPromise(
    deliverProjection({
      subject,
      payload: new TextEncoder().encode(JSON.stringify(event)),
      attempt: 1,
    }).pipe(
      Effect.provideService(ProjectCatalogue, {
        record: (change) =>
          Effect.sync(() => {
            changes.push(change);
            return { _tag: 'Completed' as const };
          }),
      })
    )
  );
  return { decision, changes };
}

describe('Profile deletion event', drivingAdapterUnitTests, () => {
  it('becomes a deletion with the Profile identity and version', async () => {
    expect(await deliver('profile.deleted', deleted)).toEqual({
      decision: { _tag: 'Completed' },
      changes: [
        {
          _tag: 'ProfileDeleted',
          profileId: 'profile-1',
          version: 3,
          occurrence: { source: 'wallpaperdb/profile', id: 'event-1', occurredAt: timestamp },
        },
      ],
    });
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
    expect(await deliver(subject, event)).toEqual({ decision: { _tag: 'Invalid' }, changes: [] });
  });

  it.each([
    { attempt: 5, decision: 'Retry' },
    { attempt: 2879, decision: 'Retry' },
    { attempt: 2880, decision: 'Exhausted' },
  ])(
    'results in $decision at delivery $attempt while the catalogue is unavailable',
    async ({ attempt, decision }) => {
      expect(
        await Effect.runPromise(
          deliverProjection({
            subject: 'profile.deleted',
            payload: new TextEncoder().encode(JSON.stringify(deleted)),
            attempt,
          }).pipe(
            Effect.provideService(ProjectCatalogue, {
              record: () => Effect.fail(new ProjectionUnavailable({ cause: 'controlled outage' })),
            })
          )
        )
      ).toEqual({ _tag: decision });
    }
  );

  it('keeps the Profile ID out of the logs of a failed delivery', async () => {
    const logged: string[] = [];
    await Effect.runPromise(
      deliverProjection({
        subject: 'profile.deleted',
        payload: new TextEncoder().encode(JSON.stringify(deleted)),
        attempt: 1,
      }).pipe(
        Effect.provideService(ProjectCatalogue, {
          record: () => Effect.fail(new ProjectionUnavailable({ cause: 'controlled outage' })),
        }),
        Effect.provide(Logger.layer([Logger.map(Logger.formatJson, (line) => logged.push(line))]))
      )
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('event-1');
    expect(logged[0]).not.toContain('profile-1');
  });
});
