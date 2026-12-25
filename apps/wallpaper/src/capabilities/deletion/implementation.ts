import { Clock, Effect, Layer } from 'effect';
import type { LiveWallpaper, WorkflowTrace } from '../creation/index.js';
import { Deletion, DeletionStore, type Removal } from './contract.js';

/** Outlasts the contributor's session tokens and the 7 days a command can wait. */
const fenceMs = 14 * 86_400_000;
const batchSize = 100;
const deletedVersion = 2;

const now = Clock.currentTimeMillis.pipe(Effect.map((time) => new Date(time)));

function removal(wallpaper: LiveWallpaper, deletedAt: Date, trace?: WorkflowTrace): Removal {
  const { id, assetId, state, commandId, creationEventId } = wallpaper;
  const deletionCommandId = `delete:${id}`;
  return {
    wallpaper: {
      id,
      commandId,
      creationEventId,
      deletionCommandId,
      deletedAt: deletedAt.toISOString(),
      state: 'deleted',
      assetId,
      version: deletedVersion,
    },
    ...(assetId
      ? { assetDeletion: { commandId: deletionCommandId, wallpaperId: id, assetId } }
      : {}),
    ...(assetId && state === 'published'
      ? { announcement: { wallpaperId: id, assetId, version: deletedVersion } }
      : {}),
    ...(trace ? { trace } : {}),
  };
}

export function deletionLayer(ownerNamespace: string) {
  return Layer.effect(
    Deletion,
    Effect.gen(function* () {
      const store = yield* DeletionStore;
      return Deletion.of({
        deleteWallpaper: Effect.fn('wallpaper.deletion.delete-wallpaper')(function* (wallpaperId) {
          const deletedAt = yield* now;
          return yield* store.remove(wallpaperId, (wallpaper) => removal(wallpaper, deletedAt));
        }),
        eraseContributor: Effect.fn('wallpaper.deletion.erase-contributor')(function* (command) {
          const contributor = { namespace: ownerNamespace, subject: command.contributorId };
          if ((yield* store.fence(contributor, command)) === 'conflict') return 'conflict';
          const trace: WorkflowTrace = {
            ...(command.occurrence.traceparent
              ? { traceparent: command.occurrence.traceparent }
              : {}),
            ...(command.occurrence.tracestate ? { tracestate: command.occurrence.tracestate } : {}),
          };
          for (;;) {
            const deletedAt = yield* now;
            const removed = yield* store.removeNext(
              command.commandId,
              (wallpaper) => removal(wallpaper, deletedAt, trace),
              batchSize
            );
            if (removed === 0) break;
          }
          const completedAt = yield* now;
          yield* store.complete(
            command.commandId,
            completedAt,
            new Date(completedAt.getTime() + fenceMs)
          );
          return 'erased';
        }),
        deletedAssets: Effect.fn('wallpaper.deletion.deleted-assets')(() => store.deletedAssets()),
        removeExpiredErasures: Effect.fn('wallpaper.deletion.remove-expired-erasures')(() =>
          now.pipe(Effect.flatMap((at) => store.removeExpired(at)))
        ),
      });
    })
  );
}
