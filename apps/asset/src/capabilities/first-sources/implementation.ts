import { Effect, Layer } from 'effect';
import { LifecycleStore } from '../lifecycle/index.js';
import { animationWithinLimits, type SourceOutcome, Sources } from '../sources/index.js';
import { FirstSources, type FirstSourceTarget, type FirstSourcesPolicy } from './contract.js';

const intent = { operation: 'add', expectedSourceSetRevision: '0' } as const;
const candidateKey = 'service:first-source';
const unavailable: SourceOutcome = { kind: 'unavailable' };
const tooLargeAnimation: SourceOutcome = { kind: 'rejected', reason: 'animation-limit' };

export const firstSourcesLayer = (policy: FirstSourcesPolicy) =>
  Layer.effect(
    FirstSources,
    Effect.gen(function* () {
      const assets = yield* LifecycleStore;
      const sources = yield* Sources;
      const ownerOf = Effect.fnUntraced(function* (target: FirstSourceTarget) {
        const asset = yield* assets.find(target.assetId);
        return asset?.applicationId === policy.applicationId &&
          asset.assetType === policy.assetType &&
          asset.owner.subject === target.ownerSubject
          ? asset.owner
          : null;
      });
      const deliverable = (outcome: SourceOutcome) =>
        outcome.kind === 'candidate' &&
        outcome.candidate.facts &&
        !animationWithinLimits(outcome.candidate.facts, policy.limits)
          ? tooLargeAnimation
          : outcome;
      return FirstSources.of({
        submit: Effect.fn('asset.first-sources.submit')(function* (target, bytes, context) {
          const owner = yield* ownerOf(target);
          if (!owner) return unavailable;
          const { assetId } = target;
          const proposed = yield* sources.create(owner, assetId, {
            ...intent,
            idempotencyKey: candidateKey,
            context,
          });
          if (proposed.kind !== 'candidate') return proposed;
          const { candidateId } = proposed.candidate;
          return deliverable(yield* sources.upload(owner, assetId, candidateId, bytes, context));
        }),
        accept: Effect.fn('asset.first-sources.accept')(function* (target, candidateId, context) {
          const owner = yield* ownerOf(target);
          if (!owner) return unavailable;
          const { assetId } = target;
          const found = yield* sources.status(owner, assetId, candidateId);
          if (found.kind !== 'candidate' || found.candidate.idempotencyKey !== candidateKey)
            return unavailable;
          const checked = deliverable(found);
          if (checked.kind !== 'candidate') return checked;
          return yield* sources.accept(owner, assetId, candidateId, { ...intent, context });
        }),
      });
    })
  );
