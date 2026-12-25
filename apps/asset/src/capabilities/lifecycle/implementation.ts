import { Clock, Effect, Layer } from 'effect';
import {
  Lifecycle,
  LifecycleFailure,
  LifecycleStore,
  type Acceptance,
  type Command,
  type LifecyclePolicy,
} from './contract.js';

const ownedPageSize = 100;
const dayMs = 24 * 60 * 60 * 1000;
const ownerFenceMs = 14 * dayMs;
/** Shorter than the owner fence and the 30-day command record, so a creation that waited in a
 * stream or quarantine can neither outlive an erasure nor run twice. */
const creationAgeLimitMs = 10 * dayMs;
const maxFutureSkewMs = 60 * 60 * 1000;

function canonical(command: Command) {
  if ('invalid' in command)
    return JSON.stringify([
      command.operation,
      'malformed',
      command.payloadIdentity,
      command.commandId,
      command.applicationReference,
    ]);
  return JSON.stringify([
    command.operation,
    command.commandId,
    command.applicationReference,
    ...(command.operation === 'create' ? [command.assetType] : []),
    ...(command.operation === 'delete' ? [command.assetId] : []),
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
          const now = yield* Clock.currentTimeMillis;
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
          else if (command.operation === 'erase-owner')
            decision = {
              kind: 'erase-owner',
              owner: { namespace: creator.ownerNamespace, subject: command.ownerSubject },
              fencedUntil: new Date(now + ownerFenceMs),
            };
          else if (!creator.allowedTypes.includes(command.assetType))
            decision = { kind: 'reject', reason: 'unsupported-type' };
          else if (
            now - command.issuedAt.getTime() > creationAgeLimitMs ||
            command.issuedAt.getTime() - now > maxFutureSkewMs
          )
            decision = { kind: 'reject', reason: 'expired-command' };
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
              cause: 'unknown-application',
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
