import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import {
  Maintenance,
  MaintenanceStore,
  ProfileEvents,
  maintenanceLayer,
} from '../src/capabilities/maintenance/index.js';
import { Profiles } from '../src/capabilities/profile/index.js';
import { unusedWallpaperHistory } from './helpers/maintenance.js';
import { publishedOutboxContract } from './contracts/published-outbox.js';
import { controlledPublishedOutbox } from './helpers/controlled-published-outbox.js';
import { capabilityTests } from './helpers/tags.js';

const now = new Date('2030-01-08T00:00:00.000Z');
const sevenDaysAgo = now.getTime() - 7 * 86_400_000;

publishedOutboxContract(capabilityTests, async () => controlledPublishedOutbox());

async function prune(
  outbox: ReturnType<typeof controlledPublishedOutbox>,
  isStopping?: () => boolean
) {
  const unused = () => Effect.die('Unexpected maintenance operation');
  return Effect.runPromise(
    Maintenance.use((maintenance) => maintenance.prunePublications(now, isStopping)).pipe(
      Effect.provide(
        maintenanceLayer({ retentionDays: 30 }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(MaintenanceStore, {
                dueAliases: unused,
                pendingEvents: unused,
                markPublished: unused,
                expiredEvents: unused,
                deleteExpiredEvent: unused,
                recordAssetCapabilities: unused,
                removeWallpaperOwnership: () => Effect.die('unexpected'),
                forgetDeletedWallpapers: () => Effect.die('unexpected'),
                recordWallpaperOwnership: unused,
                prunePublishedAttachments: outbox.prune,
              }),
              unusedWallpaperHistory,
              Layer.succeed(ProfileEvents, { publish: unused }),
              Layer.succeed(Profiles, {
                ensure: unused,
                changeHandle: unused,
                reactivateAlias: unused,
                scheduleAliasExpiry: unused,
                expireAliasImmediately: unused,
                updateDetails: unused,
                removePicture: unused,
                listPublic: unused,
                expireDueAlias: unused,
              })
            )
          )
        )
      )
    )
  );
}

it(
  'prunes a whole backlog seven days after publication and keeps newer or unpublished work',
  capabilityTests,
  async () => {
    const outbox = controlledPublishedOutbox();
    for (let index = 0; index < 250; index++)
      await outbox.add(`old-${index}`, 'published', new Date(sevenDaysAgo));
    await outbox.add('recent', 'published', new Date(sevenDaysAgo + 1));
    await outbox.add('stuck', 'pending', new Date(0));
    expect(await prune(outbox)).toBe(250);
    expect(await outbox.remaining()).toEqual(['recent', 'stuck']);
  }
);

it('starts no further batch once shutdown begins', capabilityTests, async () => {
  const outbox = controlledPublishedOutbox();
  for (let index = 0; index < 250; index++)
    await outbox.add(`old-${index}`, 'published', new Date(sevenDaysAgo));
  let checks = 0;
  const deleted = await prune(outbox, () => ++checks > 1);
  expect(deleted).toBeGreaterThan(0);
  expect(await outbox.remaining()).toHaveLength(250 - deleted);
  expect(deleted).toBeLessThan(250);
});
