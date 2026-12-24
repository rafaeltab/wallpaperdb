import { Effect, Layer } from 'effect';
import {
  Lifecycle,
  LifecycleFailure,
  LifecycleStore,
  type Acceptance,
  type Command,
  type LifecyclePolicy,
} from './contract.js';

const ownedPageSize = 100;
function canonical(command: Command) {
  if ('invalid' in command)
    return JSON.stringify([
      command.operation,
      'malformed',
      command.payloadIdentity,
      command.commandId,
      command.applicationReference,
    ]);
  return command.operation === 'create'
    ? JSON.stringify([
        command.operation,
        command.commandId,
        command.applicationReference,
        command.assetType,
      ])
    : JSON.stringify([
        command.operation,
        command.commandId,
        command.applicationReference,
        command.assetId,
      ]);
}
export function lifecycleLayer(policy: LifecyclePolicy) {
  return Layer.effect(
    Lifecycle,
    Effect.gen(function* () {
      const store = yield* LifecycleStore;
      const application = (id: string) =>
        Object.hasOwn(policy.applications, id) ? policy.applications[id] : undefined;
      return Lifecycle.of({
        command: Effect.fn('asset.lifecycle.command')(function* (applicationId, command, context) {
          const creator = application(applicationId);
          let decision: Acceptance['decision'];
          if ('invalid' in command) decision = { kind: 'reject', reason: 'malformed-command' };
          else if (!creator?.allowedOperations.includes(command.operation))
            decision = { kind: 'reject', reason: 'forbidden-operation' };
          else if (command.operation === 'delete')
            decision = {
              kind: 'delete',
              assetId: command.assetId,
              evidenceRetentionMsByType: Object.fromEntries(
                Object.entries(policy.assetTypes).map(([type, policy]) => [
                  type,
                  policy.retention.evidenceMs,
                ])
              ),
            };
          else if (!creator.allowedTypes.includes(command.assetType))
            decision = { kind: 'reject', reason: 'unsupported-type' };
          else
            decision = {
              kind: 'create',
              assetType: command.assetType,
              owner: { namespace: creator.ownerNamespace, subject: command.ownerSubject },
            };
          return yield* store.accept({
            context,
            revision: policy.revision,
            applicationId,
            canonical: canonical(command),
            ...('ownerSubject' in command ? { ownerSubject: command.ownerSubject } : {}),
            correlation: {
              commandId: command.commandId,
              applicationReference: command.applicationReference,
            },
            decision,
          });
        }),
        inspect: Effect.fn('asset.lifecycle.inspect')(function* (owner, assetId) {
          const asset = yield* store.find(assetId);
          if (
            !asset ||
            asset.owner.namespace !== owner.namespace ||
            asset.owner.subject !== owner.subject
          )
            return { kind: 'unavailable' as const };
          return {
            kind: 'found' as const,
            asset: {
              assetId: asset.id,
              assetType: asset.assetType,
              sources: [],
              defaultSourceId: null,
              sourceSetRevision: '0' as const,
            },
          };
        }),
        owned: Effect.fn('asset.lifecycle.owned')(function* (applicationId, subject, after = 0) {
          const namespace = application(applicationId)?.ownerNamespace;
          if (namespace === undefined)
            return yield* new LifecycleFailure({
              operation: 'list-owned',
              cause: 'The calling application has no Owner namespace',
            });
          const records = yield* store.owned({ namespace, subject }, after, ownedPageSize + 1);
          const page = records.slice(0, ownedPageSize);
          return {
            assets: page.map(({ position: _position, ...asset }) => asset),
            next: records.length > ownedPageSize ? (page.at(-1)?.position ?? null) : null,
          };
        }),
      });
    })
  );
}
