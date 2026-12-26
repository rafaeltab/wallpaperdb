import { Effect, Layer } from 'effect';
import {
  type Creator,
  type LiveWallpaper,
  type Publication,
  type Wallpaper,
  WorkflowStore,
} from '../../src/capabilities/creation/index.js';
import {
  DeletionStore,
  type EraseContributor,
  type Removal,
} from '../../src/capabilities/deletion/index.js';

interface Erasure {
  readonly contributor: Creator;
  readonly occurrence: EraseContributor['occurrence'];
  deletedWallpapers: number;
  completedAt: Date | null;
  expiresAt: Date | null;
  resultDueAt: Date | null;
}
export type ControlledMessage =
  | { readonly kind: 'asset-creation'; readonly wallpaperId: string }
  | ({ readonly kind: 'publication' } & Publication)
  | ({ readonly kind: 'asset-deletion' } & NonNullable<Removal['assetDeletion']>)
  | ({ readonly kind: 'deletion' } & NonNullable<Removal['announcement']>);

const same = (left: Creator, right: Creator) =>
  left.namespace === right.namespace && left.subject === right.subject;

export function controlledStore(currentTime: () => Date = () => new Date()) {
  const records = new Map<string, Wallpaper>();
  const registrations = new Set<string>();
  const erasures = new Map<string, Erasure>();
  let messages: ControlledMessage[] = [];
  const registrationKey = (wallpaper: string, candidate: string, intent: string) =>
    JSON.stringify([wallpaper, candidate, intent]);
  const live = () => [...records.values()].filter((w): w is LiveWallpaper => w.state !== 'deleted');
  const erased = (owner: Creator) =>
    [...erasures.values()].some(
      ({ contributor, expiresAt }) =>
        same(contributor, owner) && (!expiresAt || expiresAt > currentTime())
    );
  const apply = ({ wallpaper, assetDeletion, announcement }: Removal) => {
    records.set(wallpaper.id, wallpaper);
    messages = messages.filter((message) => message.wallpaperId !== wallpaper.id);
    if (assetDeletion) messages.push({ kind: 'asset-deletion', ...assetDeletion });
    if (announcement) messages.push({ kind: 'deletion', ...announcement });
  };
  const layer = Layer.merge(
    Layer.succeed(WorkflowStore, {
      listPublished: ({ after = '', limit }) =>
        Effect.sync(() =>
          live()
            .filter(({ id, state }) => state === 'published' && id > after)
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .slice(0, limit)
            .map((w) => ({
              wallpaperId: w.id,
              contributorId: w.owner.subject,
              assetId: w.assetId ?? '',
              firstSourceId: w.sourceId ?? '',
              initialAnalysisSourceId: w.initialAnalysisSourceId ?? '',
              version: w.version,
              publishedAt: w.publishedAt ?? '',
            }))
        ),
      list: (owner) => Effect.sync(() => live().filter((w) => same(w.owner, owner))),
      begin: (owner, key) =>
        Effect.sync(() => {
          if (erased(owner)) return 'contributor-erased';
          const old = live().find((w) => same(w.owner, owner) && w.key === key);
          if (old) return old;
          const wallpaper: LiveWallpaper = {
            id: `wallpaper-${records.size}`,
            owner,
            key,
            commandId: `command-${records.size}`,
            creationEventId: `event-${records.size}`,
            state: 'creating-asset',
            assetId: null,
            intent: null,
            sourceId: null,
            initialAnalysisSourceId: null,
            createdAt: '2026-10-22T00:00:00.000Z',
            version: 0,
          };
          records.set(wallpaper.id, wallpaper);
          messages.push({ kind: 'asset-creation', wallpaperId: wallpaper.id });
          return wallpaper;
        }),
      change: (selector, transition) =>
        Effect.sync(() => {
          const current =
            selector.kind === 'wallpaper'
              ? records.get(selector.id)
              : [...records.values()].find((w) => w.assetId === selector.id);
          const registered =
            !!current &&
            selector.kind === 'asset' &&
            !!selector.sourceIntent &&
            registrations.has(
              registrationKey(
                current.id,
                selector.sourceIntent.candidateId,
                selector.sourceIntent.intentId
              )
            );
          const changed = transition(current ? structuredClone(current) : null, registered);
          if (changed.registration && changed.wallpaper)
            registrations.add(
              registrationKey(
                changed.wallpaper.id,
                changed.registration.candidateId,
                changed.registration.intentId
              )
            );
          if (changed.wallpaper) records.set(changed.wallpaper.id, changed.wallpaper);
          if (changed.publication) messages.push({ kind: 'publication', ...changed.publication });
          if (changed.assetDeletion)
            messages.push({ kind: 'asset-deletion', ...changed.assetDeletion });
          return changed.result;
        }),
    }),
    Layer.succeed(DeletionStore, {
      remove: (wallpaperId, remove) =>
        Effect.sync(() => {
          const wallpaper = records.get(wallpaperId);
          if (!wallpaper) return 'unavailable';
          if (wallpaper.state === 'deleted') return 'already-deleted';
          apply(remove(wallpaper));
          return 'deleted';
        }),
      fence: (contributor, { commandId, occurrence }) =>
        Effect.sync(() => {
          const recorded = erasures.get(commandId);
          if (recorded) return same(recorded.contributor, contributor) ? 'fenced' : 'conflict';
          erasures.set(commandId, {
            contributor,
            occurrence,
            deletedWallpapers: 0,
            completedAt: null,
            expiresAt: null,
            resultDueAt: null,
          });
          return 'fenced';
        }),
      removeNext: (commandId, remove, limit) =>
        Effect.sync(() => {
          const erasure = erasures.get(commandId);
          if (!erasure || erasure.completedAt) return 0;
          const next = live()
            .filter((w) => same(w.owner, erasure.contributor))
            .slice(0, limit);
          for (const wallpaper of next) apply(remove(wallpaper));
          erasure.deletedWallpapers += next.length;
          return next.length;
        }),
      complete: (commandId, completedAt, expiresAt) =>
        Effect.sync(() => {
          const erasure = erasures.get(commandId);
          if (!erasure) return;
          erasure.completedAt ??= completedAt;
          erasure.expiresAt ??= expiresAt;
          erasure.resultDueAt = completedAt;
        }),
      claimResult: (now, leasedUntil) =>
        Effect.sync(() => {
          for (const [commandId, erasure] of erasures) {
            const { completedAt, resultDueAt, deletedWallpapers, occurrence } = erasure;
            if (!completedAt || !resultDueAt || resultDueAt > now) continue;
            erasure.resultDueAt = leasedUntil;
            return { commandId, deletedWallpapers, completedAt, occurrence, leasedUntil };
          }
          return null;
        }),
      resultSent: ({ commandId, leasedUntil }) =>
        Effect.sync(() => {
          const erasure = erasures.get(commandId);
          if (erasure?.resultDueAt?.getTime() === leasedUntil.getTime()) erasure.resultDueAt = null;
        }),
      deletedAssets: () =>
        Effect.sync(() =>
          [...records.values()].flatMap(({ state, assetId }) =>
            state === 'deleted' && assetId ? [assetId] : []
          )
        ),
      removeExpired: (now) =>
        Effect.sync(() => {
          for (const [commandId, { expiresAt, resultDueAt }] of erasures)
            if (expiresAt && expiresAt <= now && resultDueAt === null) erasures.delete(commandId);
        }),
    })
  );
  return { layer, messages: () => messages, record: (id: string) => records.get(id) };
}
