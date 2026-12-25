import { DateTime, Effect, Layer } from 'effect';
import {
  Creation,
  WorkflowStore,
  type AssetResult,
  type Creator,
  type DeletedWallpaper,
  type LiveWallpaper,
  type Wallpaper,
  type WallpaperOutcome,
} from './contract.js';
const owns = (owner: Creator, wallpaper: Wallpaper | null): wallpaper is LiveWallpaper =>
  wallpaper !== null &&
  wallpaper.state !== 'deleted' &&
  owner.namespace === wallpaper.owner.namespace &&
  owner.subject === wallpaper.owner.subject;
const publishedVersion = 1;
/** The Asset may be confirmed only after the Wallpaper was deleted. */
function resultAfterDeletion(wallpaper: DeletedWallpaper, result: AssetResult) {
  if (result.commandId === wallpaper.deletionCommandId)
    return {
      wallpaper,
      result:
        result.outcome === 'rejected' ? ('requires-attention' as const) : ('applied' as const),
    };
  if (
    result.outcome !== 'created' ||
    !result.assetId ||
    wallpaper.assetId ||
    wallpaper.commandId !== result.commandId ||
    wallpaper.creationEventId !== result.creationEventId
  )
    return { wallpaper, result: 'ignored' as const };
  return {
    wallpaper: { ...wallpaper, assetId: result.assetId },
    result: 'applied' as const,
    assetDeletion: {
      commandId: wallpaper.deletionCommandId,
      wallpaperId: wallpaper.id,
      assetId: result.assetId,
    },
  };
}
const answersCreation = (wallpaper: LiveWallpaper, result: AssetResult) =>
  wallpaper.commandId === result.commandId &&
  wallpaper.creationEventId === result.creationEventId &&
  (result.outcome === 'rejected' || (result.outcome === 'created' && Boolean(result.assetId)));

export function creationLayer(ownerNamespace: string) {
  return Layer.effect(
    Creation,
    Effect.gen(function* () {
      const store = yield* WorkflowStore;
      return Creation.of({
        listPublished: (page) =>
          store.listPublished({ ...page, limit: Math.min(Math.max(1, page.limit), 201) }),
        list: (owner, before) =>
          owner.namespace === ownerNamespace ? store.list(owner, before) : Effect.succeed([]),
        begin: (owner, key, trace) =>
          owner.namespace !== ownerNamespace
            ? Effect.succeed({ kind: 'forbidden' })
            : !/^[\x21-\x7e]{1,128}$/.test(key)
              ? Effect.succeed({ kind: 'conflict' })
              : store.begin(owner, key, trace).pipe(
                  Effect.map((begun) =>
                    begun === 'contributor-erased'
                      ? { kind: begun }
                      : { kind: 'wallpaper' as const, wallpaper: begun }
                  ),
                  Effect.withSpan('wallpaper.creation.begin')
                ),
        get: (owner, id) =>
          store.change<WallpaperOutcome>({ kind: 'wallpaper', id }, (wallpaper) => ({
            wallpaper,
            result: owns(owner, wallpaper)
              ? { kind: 'wallpaper', wallpaper }
              : { kind: 'unavailable' },
          })),
        expectSource: (owner, id, intent) =>
          store
            .change<WallpaperOutcome>({ kind: 'wallpaper', id }, (wallpaper) => {
              if (!owns(owner, wallpaper)) return { wallpaper, result: { kind: 'unavailable' } };
              if (wallpaper.state !== 'awaiting-source' && wallpaper.state !== 'accepting-source')
                return { wallpaper, result: { kind: 'conflict' } };
              if (
                ![intent.candidateId, intent.intentId].every(
                  (value) =>
                    typeof value === 'string' &&
                    new TextEncoder().encode(value).length > 0 &&
                    new TextEncoder().encode(value).length <= 256
                )
              )
                return { wallpaper, result: { kind: 'conflict' } };
              wallpaper.state = 'accepting-source';
              wallpaper.intent = intent;
              return { wallpaper, result: { kind: 'wallpaper', wallpaper }, registration: intent };
            })
            .pipe(Effect.withSpan('wallpaper.creation.expect-source')),
        assetResult: (result) =>
          store
            .change<'applied' | 'ignored' | 'requires-attention'>(
              { kind: 'wallpaper', id: result.wallpaperId },
              (wallpaper) => {
                if (wallpaper?.state === 'deleted') return resultAfterDeletion(wallpaper, result);
                if (wallpaper?.state !== 'creating-asset' || !answersCreation(wallpaper, result))
                  return { wallpaper, result: 'ignored' };
                wallpaper.attentionRequired = false;
                wallpaper.state = result.outcome === 'created' ? 'awaiting-source' : 'failed';
                wallpaper.assetId = result.outcome === 'created' ? result.assetId : null;
                return { wallpaper, result: 'applied' };
              }
            )
            .pipe(Effect.withSpan('wallpaper.creation.asset-result')),
        sourceAccepted: Effect.fn('wallpaper.creation.source-accepted')(function* (confirmation) {
          const publishedAt = DateTime.formatIso(yield* DateTime.now);
          return yield* store.change<'applied' | 'ignored'>(
            {
              kind: 'asset',
              id: confirmation.assetId,
              sourceIntent: {
                candidateId: confirmation.candidateId,
                intentId: confirmation.intentId,
              },
            },
            (wallpaper, registered) => {
              if (
                wallpaper?.state !== 'accepting-source' ||
                !registered ||
                confirmation.sourceId !== confirmation.defaultSourceId ||
                confirmation.sourceId !== confirmation.initialAnalysisSourceId
              )
                return { wallpaper, result: 'ignored' };
              wallpaper.attentionRequired = false;
              wallpaper.state = 'published';
              wallpaper.version = publishedVersion;
              wallpaper.publishedAt = publishedAt;
              wallpaper.intent = {
                candidateId: confirmation.candidateId,
                intentId: confirmation.intentId,
              };
              wallpaper.sourceId = confirmation.sourceId;
              wallpaper.initialAnalysisSourceId = confirmation.initialAnalysisSourceId;
              return {
                wallpaper,
                result: 'applied',
                publication: {
                  id: `published:${wallpaper.id}`,
                  wallpaperId: wallpaper.id,
                  contributorId: wallpaper.owner.subject,
                  version: wallpaper.version,
                  publishedAt,
                  assetId: confirmation.assetId,
                  firstSourceId: confirmation.sourceId,
                  initialAnalysisSourceId: confirmation.initialAnalysisSourceId,
                  causationId: confirmation.occurrenceId,
                  ...(confirmation.trace ? { trace: confirmation.trace } : {}),
                },
              };
            }
          );
        }),
      });
    })
  );
}
