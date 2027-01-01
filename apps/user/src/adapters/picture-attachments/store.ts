import { randomUUID } from 'node:crypto';
import { and, eq, ne, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import {
  AttachmentStore,
  AttachmentDelivery,
  AttachmentFailure,
  type AttachmentProfile,
  type PictureAttachment,
  type AttachmentStore as Store,
  type AttachmentSnapshot,
  type AttachmentSelector,
  type AttachmentTrace,
  type AttachmentTransition,
} from '../../capabilities/picture-attachments/index.js';
import {
  profiles,
  profilePictureImports,
  pictureAttachmentIntents,
  pictureAttachmentSlots,
  attachmentSourceIntents,
} from '../../db/schema.js';
import {
  Database,
  appendProfileEvent,
  currentTrace,
  databaseDiagnostic,
  endPictureImport,
  persistAttachment,
  type ProfileEventTraceMetadata,
} from '../database/index.js';
import { makeDelivery } from './delivery.js';
import type { AttachmentDatabase, AttachmentQuery } from './types.js';
class AttachmentDecisionDefect {
  constructor(readonly cause: unknown) {}
}
class AttachmentInvariant extends Error {
  readonly _tag = 'AttachmentInvariant';
}
function decideAttachment<A>(
  decide: (snapshot: AttachmentSnapshot) => AttachmentTransition<A>,
  snapshot: AttachmentSnapshot
): AttachmentTransition<A> {
  try {
    return decide(snapshot);
  } catch (cause) {
    throw new AttachmentDecisionDefect(cause);
  }
}
type AttachmentTransaction = Parameters<Parameters<AttachmentDatabase['transaction']>[0]>[0];

async function loadLockedIntents(
  tx: AttachmentTransaction,
  selector: AttachmentSelector,
  profileId: string,
  selectedId: string | undefined
) {
  const [slot] = await tx
    .select()
    .from(pictureAttachmentSlots)
    .where(eq(pictureAttachmentSlots.profileId, profileId));
  const [record] = await tx
    .select()
    .from(pictureAttachmentIntents)
    .where(
      selector.kind === 'begin'
        ? and(
            eq(pictureAttachmentIntents.profileId, profileId),
            eq(pictureAttachmentIntents.key, selector.key),
            sql`${pictureAttachmentIntents.state}->>'expectedVersion' = ${String(selector.expectedVersion)}`
          )
        : eq(pictureAttachmentIntents.id, selectedId ?? '')
    )
    .for('update');
  const [previous] = slot
    ? await tx
        .select()
        .from(pictureAttachmentIntents)
        .where(eq(pictureAttachmentIntents.id, slot.intentId))
        .for('update')
    : [];
  return { slot, record, previous };
}

async function persistIntentTransition(
  tx: AttachmentTransaction,
  profileId: string,
  changed: AttachmentTransition<unknown>,
  creationId: string | undefined
) {
  for (const intent of [changed.intent, changed.previous]) {
    if (intent)
      await persistAttachment(tx, intent, creationId !== undefined && intent.id === creationId);
  }
  if (changed.registration && changed.intent)
    await tx
      .insert(attachmentSourceIntents)
      .values({ attachmentId: changed.intent.id, ...changed.registration })
      .onConflictDoNothing();
  if (changed.select && changed.intent)
    await tx
      .insert(pictureAttachmentSlots)
      .values({ profileId, intentId: changed.intent.id })
      .onConflictDoUpdate({
        target: pictureAttachmentSlots.profileId,
        set: { intentId: changed.intent.id },
      });
  if (changed.endImport) await endPictureImport(tx, profileId);
}

function assertLockedAttachment(
  profile: AttachmentProfile,
  slotIntentId: string | undefined,
  intent: AttachmentTransition<unknown>['intent'],
  attachment: NonNullable<AttachmentTransition<unknown>['attach']>
): void {
  if (
    !intent ||
    slotIntentId !== intent.id ||
    profile.version !== intent.expectedVersion ||
    profile.pictureAssetId !== null ||
    intent.assetId !== attachment.assetId
  )
    throw new AttachmentInvariant('Attachment decision violated locked Profile identity');
}

async function attachToLockedProfile(
  tx: AttachmentTransaction,
  profileId: string,
  profile: typeof profiles.$inferSelect,
  attachment: NonNullable<AttachmentTransition<unknown>['attach']>,
  origin: PictureAttachment['origin']
) {
  const now = new Date();
  const [updated] = await tx
    .update(profiles)
    .set({
      pictureAssetId: attachment.assetId,
      version: profile.version + 1,
      updatedAt: now,
    })
    .where(eq(profiles.id, profileId))
    .returning();
  if (!updated) throw new AttachmentInvariant('Locked Profile disappeared');
  await endPictureImport(tx, profileId);
  await appendProfileEvent(
    tx,
    updated,
    {
      type: 'picture-changed',
      before: profile.pictureAssetId,
      after: attachment.assetId,
      source: origin ?? 'upload',
      asset: null,
    },
    now,
    {
      traceParent: attachment.trace?.traceparent ?? null,
      traceState: attachment.trace?.tracestate ?? null,
    }
  );
}

async function resolveIntentSelection(tx: AttachmentTransaction, selector: AttachmentSelector) {
  if (selector.kind === 'begin' || selector.kind === 'import')
    return { profileId: selector.profileId, selectedId: undefined };
  const selected = (
    await tx
      .select()
      .from(pictureAttachmentIntents)
      .where(
        selector.kind === 'intent'
          ? eq(pictureAttachmentIntents.id, selector.id)
          : eq(pictureAttachmentIntents.assetId, selector.id)
      )
  )[0];
  return { profileId: selected?.profileId, selectedId: selected?.id };
}

/** An erased Profile leaves its intent until Asset confirms the deletion. */
async function changeErasedAttachment<A>(
  tx: AttachmentTransaction,
  selectedId: string | undefined,
  decide: (snapshot: AttachmentSnapshot) => AttachmentTransition<A>
): Promise<A> {
  const [record] = selectedId
    ? await tx
        .select()
        .from(pictureAttachmentIntents)
        .where(eq(pictureAttachmentIntents.id, selectedId))
        .for('update')
    : [];
  const changed = decideAttachment(decide, {
    intent: record?.state ?? null,
    previous: null,
    profile: null,
    existing: record !== undefined,
    registered: false,
    importing: false,
  });
  if (record && changed.intent) await persistAttachment(tx, changed.intent);
  return changed.result;
}

const attachmentTrace = ({
  traceParent,
  traceState,
}: ProfileEventTraceMetadata): AttachmentTrace | undefined =>
  traceParent
    ? { traceparent: traceParent, ...(traceState ? { tracestate: traceState } : {}) }
    : undefined;

function draftAttachment(
  selector: AttachmentSelector,
  profile: typeof profiles.$inferSelect,
  trace: AttachmentTrace | undefined
): PictureAttachment | null {
  const id = `pic_${randomUUID()}`;
  return selector.kind === 'begin' || selector.kind === 'import'
    ? {
        id,
        profileId: profile.id,
        ...(selector.kind === 'import'
          ? { key: `clerk-import:${id}`, origin: 'clerk-import', expectedVersion: profile.version }
          : { key: selector.key, expectedVersion: selector.expectedVersion }),
        commandId: randomUUID(),
        creationEventId: randomUUID(),
        deleteCommandId: randomUUID(),
        deletionEventId: randomUUID(),
        createdAt: new Date().toISOString(),
        state: 'creating-asset',
        assetId: null,
        sourceIntent: null,
        sourceId: null,
        deletion: 'none',
        ...(trace ? { trace } : {}),
      }
    : null;
}

async function hasRegisteredSource(
  tx: AttachmentTransaction,
  before: PictureAttachment | null,
  selector: AttachmentSelector
): Promise<boolean> {
  const source = selector.kind === 'asset' ? selector.sourceIntent : undefined;
  const registration =
    before && source
      ? await tx
          .select()
          .from(attachmentSourceIntents)
          .where(
            and(
              eq(attachmentSourceIntents.attachmentId, before.id),
              eq(attachmentSourceIntents.candidateId, source.candidateId),
              eq(attachmentSourceIntents.intentId, source.intentId)
            )
          )
          .limit(1)
      : [];
  return registration.length === 1;
}

/** Locks the import job after its Profile and before the attachments. */
async function isImporting(
  tx: AttachmentTransaction,
  selector: AttachmentSelector,
  profile: typeof profiles.$inferSelect
): Promise<boolean> {
  if (selector.kind !== 'import' || profile.pictureAssetId !== null) return false;
  const jobs = await tx
    .select({ profileId: profilePictureImports.profileId })
    .from(profilePictureImports)
    .where(
      and(
        eq(profilePictureImports.profileId, profile.id),
        eq(profilePictureImports.leaseToken, selector.leaseToken),
        ne(profilePictureImports.status, 'complete')
      )
    )
    .for('update');
  return jobs.length > 0;
}

async function loadLockedSnapshot(
  tx: AttachmentTransaction,
  selector: AttachmentSelector,
  profile: typeof profiles.$inferSelect,
  selectedId: string | undefined,
  trace: AttachmentTrace | undefined
) {
  const importing = await isImporting(tx, selector, profile);
  const { slot, record, previous } = await loadLockedIntents(tx, selector, profile.id, selectedId);
  const draft = draftAttachment(selector, profile, trace);
  const before = record?.state ?? null;
  const registered = await hasRegisteredSource(tx, before, selector);
  const slotIntentId = slot?.intentId;
  const snapshot = structuredClone({
    intent: before ?? draft,
    previous: previous?.state ?? null,
    profile: {
      id: profile.id,
      version: profile.version,
      pictureAssetId: profile.pictureAssetId,
      pictureIntentId: slotIntentId ?? null,
    },
    existing: !!before,
    registered,
    importing,
  });
  return { snapshot, slotIntentId, creationId: before ? undefined : draft?.id };
}

export function attachmentPostgresLayer(options: {
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly leaseMs: number;
}) {
  return Layer.effectContext(
    Effect.gen(function* () {
      const database = yield* Database;
      const query: AttachmentQuery = (operation, run) =>
        Effect.tryPromise({
          try: (signal) => database.run(run, signal),
          catch: (cause) =>
            new AttachmentFailure({
              operation,
              cause:
                cause instanceof AttachmentDecisionDefect || cause instanceof AttachmentInvariant
                  ? cause
                  : databaseDiagnostic(cause),
            }),
        }).pipe(
          Effect.catchTag('AttachmentFailure', (failure) =>
            failure.cause instanceof AttachmentDecisionDefect
              ? Effect.die(failure.cause.cause)
              : failure.cause instanceof AttachmentInvariant
                ? Effect.die(failure.cause)
                : Effect.fail(failure)
          ),
          Effect.tapError((error) =>
            Effect.logError('Picture attachment persistence unavailable', {
              operation,
              cause: error.cause,
            })
          ),
          Effect.withSpan(`pictures.attachment.store.${operation}`)
        );
      const store: Store = {
        change: (selector, decide) =>
          Effect.gen(function* () {
            // An import has no request to continue from, only the worker's own span.
            const trace =
              selector.kind === 'begin'
                ? selector.trace
                : selector.kind === 'import'
                  ? attachmentTrace(yield* currentTrace)
                  : undefined;
            return yield* query('transition', (db) =>
              db.transaction(async (tx) => {
                const { profileId, selectedId } = await resolveIntentSelection(tx, selector);
                if (!profileId) return changeErasedAttachment(tx, selectedId, decide);
                const [profile] = await tx
                  .select()
                  .from(profiles)
                  .where(eq(profiles.id, profileId))
                  .for('update');
                if (!profile) return changeErasedAttachment(tx, selectedId, decide);
                const { snapshot, slotIntentId, creationId } = await loadLockedSnapshot(
                  tx,
                  selector,
                  profile,
                  selectedId,
                  trace
                );
                const changed = decideAttachment(decide, snapshot);
                await persistIntentTransition(tx, profileId, changed, creationId);
                if (changed.attach) {
                  assertLockedAttachment(
                    snapshot.profile,
                    slotIntentId,
                    changed.intent,
                    changed.attach
                  );
                  await attachToLockedProfile(
                    tx,
                    profileId,
                    profile,
                    changed.attach,
                    changed.intent?.origin
                  );
                }
                return changed.result;
              })
            );
          }),
      };
      return Context.make(AttachmentStore, store).pipe(
        Context.add(AttachmentDelivery, makeDelivery(query, options))
      );
    })
  );
}
