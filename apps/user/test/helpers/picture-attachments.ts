import { Effect, Layer } from 'effect';
import {
  AttachmentStore,
  PictureAttachments,
  pictureAttachmentsLayer,
  type AttachmentProfile,
  type AttachmentStore as Store,
  type PictureAttachment,
} from '../../src/capabilities/picture-attachments/index.js';

export function controlledAttachments() {
  let sequence = 0;
  let profile: AttachmentProfile = {
    id: 'owner',
    version: 4,
    pictureAssetId: null,
    pictureIntentId: null,
  };
  let lease: string | null = null;
  const intents = new Map<string, PictureAttachment>();
  const registrations = new Set<string>();
  const obligations = new Map<string, { operation: string; assetId: string | null }>();
  const attachments: unknown[] = [];
  const store: Store = {
    change: (selector, decide) =>
      Effect.sync(() => {
        const existing =
          selector.kind === 'begin'
            ? [...intents.values()].find(
                (i) =>
                  i.profileId === selector.profileId &&
                  i.key === selector.key &&
                  i.expectedVersion === selector.expectedVersion
              )
            : selector.kind === 'intent'
              ? intents.get(selector.id)
              : selector.kind === 'asset'
                ? [...intents.values()].find((i) => i.assetId === selector.id)
                : undefined;
        const id = `intent-${++sequence}`;
        const draft: PictureAttachment | undefined =
          selector.kind === 'begin' || selector.kind === 'import'
            ? {
                id,
                profileId: selector.profileId,
                ...(selector.kind === 'import'
                  ? { key: id, origin: 'clerk-import', expectedVersion: profile.version }
                  : { key: selector.key, expectedVersion: selector.expectedVersion }),
                commandId: `create-${id}`,
                creationEventId: `created-${id}`,
                deleteCommandId: `delete-${id}`,
                deletionEventId: `deleted-${id}`,
                createdAt: '2026-10-23T00:00:00Z',
                state: 'creating-asset',
                assetId: null,
                sourceIntent: null,
                sourceId: null,
                deletion: 'none',
              }
            : undefined;
        const intent = existing ?? draft ?? null;
        const previous = profile.pictureIntentId
          ? (intents.get(profile.pictureIntentId) ?? null)
          : null;
        const changed = decide(
          structuredClone({
            intent,
            previous,
            profile: intent?.profileId === profile.id ? profile : null,
            existing: !!existing,
            importing:
              selector.kind === 'import' &&
              selector.leaseToken === lease &&
              profile.pictureAssetId === null,
            registered:
              !!intent &&
              selector.kind === 'asset' &&
              !!selector.sourceIntent &&
              registrations.has(
                JSON.stringify([
                  intent.id,
                  selector.sourceIntent.candidateId,
                  selector.sourceIntent.intentId,
                ])
              ),
          })
        );
        if (changed.registration && changed.intent)
          registrations.add(
            JSON.stringify([
              changed.intent.id,
              changed.registration.candidateId,
              changed.registration.intentId,
            ])
          );
        for (const next of [changed.intent, changed.previous])
          if (next) {
            intents.set(next.id, structuredClone(next));
            if (next.state === 'creating-asset')
              obligations.set(next.creationEventId, { operation: 'create', assetId: null });
            if (next.deletion === 'pending')
              obligations.set(next.deletionEventId, { operation: 'delete', assetId: next.assetId });
          }
        if (changed.select && changed.intent)
          profile = { ...profile, pictureIntentId: changed.intent.id };
        if (changed.endImport || changed.attach) lease = null;
        if (changed.attach) {
          profile = {
            ...profile,
            version: profile.version + 1,
            pictureAssetId: changed.attach.assetId,
          };
          attachments.push(changed.attach);
        }
        return structuredClone(changed.result);
      }),
  };
  const run = <A, E>(use: (s: PictureAttachments) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      PictureAttachments.use(use).pipe(
        Effect.provide(
          pictureAttachmentsLayer.pipe(Layer.provide(Layer.succeed(AttachmentStore, store)))
        )
      )
    );
  const begin = async (key = 'first', version = 4) => {
    const r = await run((s) => s.begin({ profileId: 'owner' }, key, version));
    if (r.kind !== 'attachment') throw new Error(r.kind);
    return r.attachment;
  };
  const created = (i: PictureAttachment, assetId = 'asset-A') =>
    run((s) =>
      s.assetResult({
        attachmentId: i.id,
        commandId: i.commandId,
        causationId: i.creationEventId,
        outcome: 'created',
        assetId,
      })
    );
  const source = (assetId = 'asset-A', candidateId = 'candidate-A', intentId = 'edit-A') =>
    run((s) =>
      s.sourceAccepted({
        assetId,
        candidateId,
        intentId,
        sourceId: 'source-A',
        defaultSourceId: 'source-A',
        initialAnalysisSourceId: 'source-A',
        occurrenceId: 'acceptance-A',
      })
    );
  const importing = (leaseToken = 'lease') =>
    run((s) => s.beginImport({ profileId: 'owner', leaseToken }));
  return {
    run,
    begin,
    importing,
    startImport: () => {
      lease = 'lease';
    },
    importActive: () => lease !== null,
    created,
    source,
    obligations,
    attachments,
    intents,
    profile: () => profile,
    editProfile: () => {
      profile = { ...profile, version: profile.version + 1 };
    },
  };
}
