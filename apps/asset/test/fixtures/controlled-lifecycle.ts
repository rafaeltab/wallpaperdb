import { Clock, Effect } from 'effect';
import {
  LifecycleFailure,
  type LifecycleStorePort,
  type OwnedAsset,
  type Owner,
  type CommandResult,
} from '../../src/capabilities/lifecycle/index.js';
export function controlledLifecycle() {
  let revision = 'revision-1';
  let sequence = 0;
  const assets = new Map<string, OwnedAsset & { position: number; createdAt: string }>();
  const deleted = new Map<string, string>();
  const commands = new Map<
    string,
    { canonical: string; ownerSubject: string | null; result: CommandResult }
  >();
  const fences = new Map<string, { command: string; until: Date }>();
  const ownerKey = (owner: Owner) => JSON.stringify([owner.namespace, owner.subject]);
  const fenced = (owner: Owner, now: number) =>
    (fences.get(ownerKey(owner))?.until.getTime() ?? 0) > now;
  const remove = (id: string, applicationId: string) => {
    assets.delete(id);
    deleted.set(id, applicationId);
    for (const command of commands.values())
      if (command.result.assetId === id) command.ownerSubject = null;
  };
  const erase = (owner: Owner, command: string, until: Date) => {
    const prior = fences.get(ownerKey(owner))?.until ?? until;
    fences.set(ownerKey(owner), { command, until: prior > until ? prior : until });
    const owned = [...assets.values()].filter((asset) => ownerKey(asset.owner) === ownerKey(owner));
    for (const asset of owned) remove(asset.id, asset.applicationId);
    return owned.length;
  };
  const port: LifecycleStorePort = {
    accept: (input) =>
      Effect.gen(function* () {
        if (input.revision !== revision)
          return yield* Effect.fail(
            new LifecycleFailure({ operation: 'inactive-policy', cause: null })
          );
        const now = yield* Clock.currentTimeMillis;
        return yield* Effect.sync(() => {
          const key = JSON.stringify([input.applicationId, input.correlation.commandId]);
          const prior = commands.get(key);
          const erased = [...fences].find(([, fence]) => fence.command === key)?.[0];
          if (prior)
            return prior.canonical === input.canonical &&
              (prior.ownerSubject === null || prior.ownerSubject === input.ownerSubject) &&
              (erased === undefined ||
                (input.decision.kind === 'erase-owner' &&
                  erased === ownerKey(input.decision.owner)))
              ? structuredClone(prior.result)
              : {
                  ...input.correlation,
                  outcome: 'rejected' as const,
                  assetId: null,
                  reason: 'idempotency-conflict' as const,
                };
          const decision = input.decision;
          let result: CommandResult;
          if (decision.kind === 'create' && fenced(decision.owner, now))
            result = {
              ...input.correlation,
              outcome: 'rejected',
              assetId: null,
              reason: 'owner-erased',
            };
          else if (decision.kind === 'erase-owner')
            result = {
              ...input.correlation,
              outcome: 'owner-erased',
              assetId: null,
              deletedAssets: erase(decision.owner, key, decision.fencedUntil),
            };
          else if (decision.kind === 'create') {
            const id = `asset_controlled_${++sequence}`;
            assets.set(
              id,
              structuredClone({
                id,
                applicationId: input.applicationId,
                assetType: decision.assetType,
                owner: decision.owner,
                position: sequence,
                createdAt: new Date(sequence * 1000).toISOString(),
              })
            );
            result = { ...input.correlation, outcome: 'created', assetId: id };
          } else if (
            decision.kind === 'delete' &&
            (assets.get(decision.assetId)?.applicationId === input.applicationId ||
              deleted.get(decision.assetId) === input.applicationId)
          ) {
            const outcome = deleted.has(decision.assetId) ? 'already-deleted' : 'deleted';
            remove(decision.assetId, input.applicationId);
            result = { ...input.correlation, outcome, assetId: decision.assetId };
          } else
            result = {
              ...input.correlation,
              outcome: 'rejected',
              assetId: null,
              reason: decision.kind === 'reject' ? decision.reason : 'unavailable-asset',
            };
          commands.set(key, {
            canonical: input.canonical,
            ownerSubject: result.outcome === 'created' ? (input.ownerSubject ?? null) : null,
            result: structuredClone(result),
          });
          return result;
        });
      }),
    find: (id) =>
      Effect.sync(() => {
        const asset = assets.get(id);
        if (!asset) return null;
        const { position: _position, createdAt: _createdAt, ...owned } = asset;
        return structuredClone(owned);
      }),
    owned: (owner, after, limit) =>
      Effect.sync(() =>
        [...assets.values()]
          .filter(
            (asset) =>
              asset.owner.namespace === owner.namespace &&
              asset.owner.subject === owner.subject &&
              asset.position > after
          )
          .sort((left, right) => left.position - right.position)
          .slice(0, limit)
          .map(({ owner: _owner, ...asset }) => structuredClone(asset))
      ),
  };
  return {
    port,
    /** Everything the store still holds, as text. */
    recorded: () => JSON.stringify([[...assets], [...deleted], [...commands], [...fences]]),
    activate: async (next: string) => {
      revision = next;
    },
  };
}
