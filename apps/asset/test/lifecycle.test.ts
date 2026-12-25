import { controlledLifecycle } from './fixtures/controlled-lifecycle.js';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';
import { Lifecycle, LifecycleStore, lifecycleLayer } from '../src/capabilities/lifecycle/index.js';
import { capabilityTests } from './helpers/tags.js';

it(
  'creates a stable empty Asset whose inspection requires both Owner parts',
  capabilityTests,
  async () => {
    const controlled = controlledLifecycle();
    await controlled.activate('policy-1');
    const port = controlled.port;
    const runtime = ManagedRuntime.make(
      lifecycleLayer({
        assetTypes: {},
        revision: 'policy-1',
        applications: {
          user: {
            ownerNamespace: 'clerk',
            allowedOperations: ['create'],
            allowedTypes: ['picture'],
          },
        },
      }).pipe(Layer.provide(Layer.succeed(LifecycleStore, port)))
    );
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const service = yield* Lifecycle;
          const send = (
            app: string,
            command: import('../src/capabilities/lifecycle/index.js').Command
          ) =>
            service.command(app, command, {
              occurrence: { source: 'https://test/app', id: 'occurrence-1' },
            });
          const command = {
            operation: 'create' as const,
            commandId: 'create-1',
            applicationReference: 'profile-1',
            assetType: 'picture',
            ownerSubject: 'owner-1',
            issuedAt: new Date(),
          };
          expect(yield* send('user', command)).toEqual({
            commandId: 'create-1',
            applicationReference: 'profile-1',
            outcome: 'created',
            assetId: 'asset_controlled_1',
          });
          expect(
            yield* service.inspect({ namespace: 'clerk', subject: 'owner-1' }, 'asset_controlled_1')
          ).toEqual({
            kind: 'found',
            asset: {
              assetId: 'asset_controlled_1',
              assetType: 'picture',
              sources: [],
              defaultSourceId: null,
              sourceSetRevision: '0',
            },
          });
          expect(
            yield* service.inspect({ namespace: 'clerk', subject: 'other' }, 'asset_controlled_1')
          ).toEqual({ kind: 'unavailable' });
          expect(
            yield* service.inspect({ namespace: 'other', subject: 'owner-1' }, 'asset_controlled_1')
          ).toEqual({ kind: 'unavailable' });
          expect(
            yield* send('user', {
              ...command,
              commandId: 'create-2',
              assetType: 'wallpaper',
            })
          ).toMatchObject({ outcome: 'rejected', reason: 'unsupported-type' });
          expect(yield* send('constructor', command)).toMatchObject({
            outcome: 'rejected',
            reason: 'forbidden-operation',
          });
          expect(
            yield* send('user', {
              operation: 'delete',
              commandId: 'delete-1',
              applicationReference: 'profile-1',
              assetId: 'asset_controlled_1',
            })
          ).toMatchObject({ outcome: 'rejected', reason: 'forbidden-operation' });
        })
      );
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'grants delete responsibility only to configured application operations and retains operation in canonical replay identity',
  capabilityTests,
  async () => {
    const accepted: import('../src/capabilities/lifecycle/index.js').Acceptance[] = [];
    const runtime = ManagedRuntime.make(
      lifecycleLayer({
        revision: 'policy-delete',
        assetTypes: { picture: { retention: { evidenceMs: 2592000000 } } },
        applications: {
          user: {
            ownerNamespace: 'clerk',
            allowedOperations: ['create', 'delete'],
            allowedTypes: ['picture'],
          },
          readonly: {
            ownerNamespace: 'clerk',
            allowedOperations: ['create'],
            allowedTypes: ['picture'],
          },
        },
      }).pipe(
        Layer.provide(
          Layer.succeed(LifecycleStore, {
            find: () => Effect.succeed(null),
            owned: () => Effect.succeed([]),
            accept: (input) =>
              Effect.sync(() => {
                accepted.push(input);
                return input.decision.kind === 'delete'
                  ? {
                      ...input.correlation,
                      outcome: 'deleted' as const,
                      assetId: input.decision.assetId,
                    }
                  : {
                      ...input.correlation,
                      outcome: 'rejected' as const,
                      assetId: null,
                      reason:
                        input.decision.kind === 'reject'
                          ? input.decision.reason
                          : ('unsupported-type' as const),
                    };
              }),
          })
        )
      )
    );
    const deletion = {
      operation: 'delete' as const,
      commandId: 'command-1',
      applicationReference: 'opaque-reference',
      assetId: 'asset_one',
    };
    try {
      for (const app of ['user', 'readonly', 'unknown']) {
        const result = await runtime.runPromise(
          Lifecycle.use((s) =>
            s.command(app, deletion, {
              occurrence: { source: 'https://test/app', id: `event-${app}` },
            })
          )
        );
        expect(result).toMatchObject(
          app === 'user'
            ? { outcome: 'deleted', assetId: 'asset_one' }
            : { outcome: 'rejected', reason: 'forbidden-operation' }
        );
      }
      expect(accepted[0]).toMatchObject({
        applicationId: 'user',
        revision: 'policy-delete',
        canonical: '["delete","command-1","opaque-reference","asset_one"]',
        decision: {
          kind: 'delete',
          assetId: 'asset_one',
          evidenceRetentionMsByType: { picture: 2592000000 },
        },
      });
      expect(accepted.slice(1).map((input) => input.decision)).toEqual([
        { kind: 'reject', reason: 'forbidden-operation' },
        { kind: 'reject', reason: 'forbidden-operation' },
      ]);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'forgets the owner of a deleted Asset without changing what its creation command returns',
  capabilityTests,
  async () => {
    const controlled = controlledLifecycle();
    await controlled.activate('policy-1');
    const runtime = ManagedRuntime.make(
      lifecycleLayer({
        assetTypes: { picture: { retention: { evidenceMs: 1000 } } },
        revision: 'policy-1',
        applications: {
          user: {
            ownerNamespace: 'clerk',
            allowedOperations: ['create', 'delete'],
            allowedTypes: ['picture'],
          },
        },
      }).pipe(Layer.provide(Layer.succeed(LifecycleStore, controlled.port)))
    );
    const send = (command: import('../src/capabilities/lifecycle/index.js').Command) =>
      runtime.runPromise(
        Lifecycle.use((service) =>
          service.command('user', command, {
            occurrence: { source: 'https://test/app', id: 'occurrence-1' },
          })
        )
      );
    const creation = {
      operation: 'create' as const,
      commandId: 'create-1',
      applicationReference: 'attachment-1',
      assetType: 'picture',
      ownerSubject: 'user_forgotten',
      issuedAt: new Date(),
    };
    try {
      const created = await send(creation);
      if (created.outcome !== 'created') throw new Error('Expected creation');
      expect(controlled.recorded()).toContain('user_forgotten');
      expect(await send({ ...creation, ownerSubject: 'user_other' })).toMatchObject({
        outcome: 'rejected',
        reason: 'idempotency-conflict',
      });
      await send({
        operation: 'delete',
        commandId: 'delete-1',
        applicationReference: 'attachment-1',
        assetId: created.assetId,
      });
      expect(controlled.recorded()).not.toContain('user_forgotten');
      expect(await send(creation)).toEqual(created);
      expect(controlled.recorded()).not.toContain('user_forgotten');
    } finally {
      await runtime.dispose();
    }
  }
);

const day = 24 * 60 * 60 * 1000;
const start = Date.parse('2030-01-01T00:00:00.000Z');

/** Runs commands against one controlled store, each at its own time. */
async function withErasureApplications(
  run: (fixture: {
    readonly sendAt: (
      time: number,
      applicationId: string,
      command: import('../src/capabilities/lifecycle/index.js').Command
    ) => Promise<import('../src/capabilities/lifecycle/index.js').CommandResult>;
    readonly recorded: () => string;
  }) => Promise<void>
) {
  const controlled = controlledLifecycle();
  await controlled.activate('policy-1');
  const runtime = ManagedRuntime.make(
    Layer.merge(
      TestClock.layer(),
      lifecycleLayer({
        assetTypes: {
          picture: { retention: { evidenceMs: 1000 } },
          wallpaper: { retention: { evidenceMs: 1000 } },
        },
        revision: 'policy-1',
        applications: {
          user: {
            ownerNamespace: 'clerk',
            allowedOperations: ['create', 'delete', 'erase-owner'],
            allowedTypes: ['picture'],
          },
          wallpaper: {
            ownerNamespace: 'clerk',
            allowedOperations: ['create', 'delete'],
            allowedTypes: ['wallpaper'],
          },
        },
      }).pipe(Layer.provide(Layer.succeed(LifecycleStore, controlled.port)))
    )
  );
  try {
    await run({
      sendAt: (time, applicationId, command) =>
        runtime.runPromise(
          TestClock.setTime(time).pipe(
            Effect.andThen(
              Lifecycle.use((service) =>
                service.command(applicationId, command, {
                  occurrence: { source: 'https://test/app', id: command.commandId },
                })
              )
            )
          )
        ),
      recorded: controlled.recorded,
    });
  } finally {
    await runtime.dispose();
  }
}
const createFor = (
  ownerSubject: string,
  commandId: string,
  assetType: string,
  issuedAt: number
) => ({
  operation: 'create' as const,
  commandId,
  applicationReference: 'reference',
  assetType,
  ownerSubject,
  issuedAt: new Date(issuedAt),
});
const eraseOwner = (ownerSubject: string) => ({
  operation: 'erase-owner' as const,
  commandId: 'erase-1',
  applicationReference: 'reference',
  ownerSubject,
});

it(
  'erases Assets of types the erasing application may not create, then fences the Owner for 14 days',
  capabilityTests,
  () =>
    withErasureApplications(async ({ sendAt, recorded }) => {
      await sendAt(start, 'wallpaper', createFor('user_1', 'wallpaper-1', 'wallpaper', start));
      await sendAt(start, 'user', createFor('user_1', 'picture-1', 'picture', start));
      expect(await sendAt(start, 'user', eraseOwner('user_1'))).toEqual({
        commandId: 'erase-1',
        applicationReference: 'reference',
        outcome: 'owner-erased',
        assetId: null,
        deletedAssets: 2,
      });
      const createAt = (time: number, commandId: string) =>
        sendAt(time, 'wallpaper', createFor('user_1', commandId, 'wallpaper', time));
      expect(await createAt(start + 14 * day - 1, 'late')).toMatchObject({
        outcome: 'rejected',
        reason: 'owner-erased',
      });
      // Only the fence itself may name the erased Owner.
      expect(recorded().match(/user_1/g)).toHaveLength(1);
      expect(await createAt(start + 14 * day, 'after')).toMatchObject({ outcome: 'created' });
    })
);

it(
  'refuses an erasure from an application without the operation and leaves the Assets alone',
  capabilityTests,
  () =>
    withErasureApplications(async ({ sendAt }) => {
      const creation = createFor('user_2', 'wallpaper-2', 'wallpaper', start);
      await sendAt(start, 'wallpaper', creation);
      expect(await sendAt(start, 'wallpaper', eraseOwner('user_2'))).toEqual({
        commandId: 'erase-1',
        applicationReference: 'reference',
        outcome: 'rejected',
        assetId: null,
        reason: 'forbidden-operation',
      });
      expect(
        await sendAt(start, 'wallpaper', createFor('user_2', 'wallpaper-3', 'wallpaper', start))
      ).toMatchObject({ outcome: 'created' });
    })
);

it(
  'refuses a creation issued more than 10 days ago without recording its Owner',
  capabilityTests,
  () =>
    withErasureApplications(async ({ sendAt, recorded }) => {
      const now = start + 10 * day;
      expect(await sendAt(now, 'user', createFor('user_3', 'old', 'picture', start - 1))).toEqual({
        commandId: 'old',
        applicationReference: 'reference',
        outcome: 'rejected',
        assetId: null,
        reason: 'expired-command',
      });
      expect(recorded()).not.toContain('user_3');
      const inTime = createFor('user_3', 'in-time', 'picture', start);
      const created = await sendAt(now, 'user', inTime);
      expect(created).toMatchObject({ outcome: 'created' });
      // A replay creates nothing, so it still learns what the first delivery did.
      expect(await sendAt(now + day, 'user', inTime)).toEqual(created);
      expect(
        await sendAt(
          now,
          'user',
          createFor('user_future', 'future', 'picture', now + 2 * 3_600_000)
        )
      ).toEqual({
        commandId: 'future',
        applicationReference: 'reference',
        outcome: 'rejected',
        assetId: null,
        reason: 'expired-command',
      });
      expect(recorded()).not.toContain('user_future');
    })
);
