import type { Effect } from 'effect';
import { beforeEach, describe, expect, it } from 'vitest';
import { MaintenanceStore } from '../src/capabilities/maintenance/index.js';
import {
  AttachmentDelivery,
  type PictureAttachment,
} from '../src/capabilities/picture-attachments/index.js';
import { PictureImportStore } from '../src/capabilities/picture-imports/index.js';
import { ProfileStore } from '../src/capabilities/profile/index.js';
import { erasureDatabase } from './helpers/erasure-database.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('erasing Asset-managed pictures', drivenAdapterIntegrationTests, () => {
  const { now, run, create, erase, attachments, rowsMentioning, ...database } = erasureDatabase();
  const claimPublications = () => run(AttachmentDelivery.use((delivery) => delivery.claim()));

  beforeEach(async () => {
    await create('owner', 'ada');
  });
  const begin = async () => {
    const result = await attachments((s) => s.begin({ profileId: 'owner' }, 'private-key', 1));
    if (result.kind !== 'attachment') throw new Error(result.kind);
    return result.attachment;
  };
  const publishAll = async () => {
    const publications = await claimPublications();
    for (const publication of publications)
      await run(AttachmentDelivery.use((delivery) => delivery.complete(publication)));
    return publications;
  };
  const result = (
    attachment: PictureAttachment,
    operation: 'create' | 'delete',
    outcome: 'created' | 'deleted' | 'already-deleted' | 'rejected',
    assetId: string | null = 'asset-1'
  ) =>
    attachments((service) =>
      service.assetResult({
        attachmentId: attachment.id,
        commandId: operation === 'create' ? attachment.commandId : attachment.deleteCommandId,
        causationId:
          operation === 'create' ? attachment.creationEventId : attachment.deletionEventId,
        outcome,
        assetId,
      })
    );
  const deletionOf = (attachment: PictureAttachment) => ({
    id: attachment.deletionEventId,
    destination: 'asset-delete',
    event: {
      type: 'asset.command.delete',
      data: {
        commandId: attachment.deleteCommandId,
        applicationReference: attachment.id,
        assetId: 'asset-1',
      },
    },
  });

  it('deletes an attached picture and forgets it once Asset confirms', async () => {
    const attachment = await begin();
    await publishAll();
    await result(attachment, 'create', 'created');
    await attachments((s) =>
      s.expectSource({ profileId: 'owner' }, attachment.id, {
        candidateId: 'private-candidate',
        intentId: 'edit',
      })
    );
    await attachments((s) =>
      s.sourceAccepted({
        assetId: 'asset-1',
        candidateId: 'private-candidate',
        intentId: 'edit',
        sourceId: 'source',
        defaultSourceId: 'source',
        initialAnalysisSourceId: 'source',
        occurrenceId: 'accepted',
      })
    );
    expect(await run(ProfileStore.use((store) => store.read('owner', now)))).toMatchObject({
      pictureAssetId: 'asset-1',
    });

    await erase();

    expect(await rowsMentioning('private-')).toEqual({});
    expect(await rowsMentioning('owner')).toEqual({
      profile_erasures: 1,
      erasure_commands: 2,
      outbox_events: 1,
    });
    expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
    expect(await result(attachment, 'delete', 'deleted')).toBe('applied');
    expect(await rowsMentioning(attachment.id)).toEqual({});
    expect(await result(attachment, 'delete', 'deleted')).toBe('ignored');
  });

  it('forgets a picture whose Asset EraseOwner deleted first', async () => {
    const attachment = await begin();
    await publishAll();
    await result(attachment, 'create', 'created');
    await erase();
    await publishAll();
    expect(await result(attachment, 'delete', 'already-deleted')).toBe('applied');
    expect(await rowsMentioning(attachment.id)).toEqual({});
  });

  it('deletes an Asset whose creation Asset confirms after the erasure', async () => {
    const attachment = await begin();
    await publishAll();
    await erase();
    expect(await claimPublications()).toEqual([]);
    expect(await result(attachment, 'create', 'created')).toBe('applied');
    expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
    expect(await rowsMentioning('owner')).toEqual({
      profile_erasures: 1,
      erasure_commands: 2,
      outbox_events: 1,
    });
  });

  it('still deletes the Asset when both sent commands were pruned', async () => {
    const prune = () =>
      run(
        MaintenanceStore.use((store) =>
          store.prunePublishedAttachments(new Date(Date.now() + 86_400_000))
        )
      );
    const attachment = await begin();
    await publishAll();
    expect(await prune()).toBe(1);
    await erase();
    expect(await result(attachment, 'create', 'created')).toBe('applied');
    expect(await prune()).toBe(0);
    expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
    expect(await prune()).toBe(1);
    expect(await result(attachment, 'delete', 'deleted')).toBe('applied');
    expect(await rowsMentioning(attachment.id)).toEqual({});
  });

  it('forgets a sent creation that Asset rejects after the erasure', async () => {
    const attachment = await begin();
    await publishAll();
    await erase();
    expect(await result(attachment, 'create', 'rejected', null)).toBe('applied');
    expect(await rowsMentioning(attachment.id)).toEqual({});
  });

  it('withdraws a creation that was never sent', async () => {
    const attachment = await begin();
    await erase();
    expect(await claimPublications()).toEqual([]);
    expect(await rowsMentioning(attachment.id)).toEqual({});
  });

  it('settles a creation that was being published during the erasure', async () => {
    const attachment = await begin();
    const [publication] = await claimPublications();
    if (!publication) throw new Error('fixture publication missing');
    await erase();
    await run(AttachmentDelivery.use((delivery) => delivery.complete(publication)));
    expect(await result(attachment, 'create', 'created')).toBe('applied');
    expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
  });

  it('refuses new attachments and hides the remaining one', async () => {
    const attachment = await begin();
    await publishAll();
    await erase();
    const owner = { profileId: 'owner' };
    expect(await attachments((s) => s.begin(owner, 'next', 1))).toEqual({ kind: 'unavailable' });
    expect(await attachments((s) => s.get(owner, attachment.id))).toEqual({
      kind: 'unavailable',
    });
  });

  describe('that a Clerk import is saving', () => {
    const imports = <A>(use: (store: PictureImportStore) => Effect.Effect<A, unknown>) =>
      run(PictureImportStore.use(use));
    const owner = { profileId: 'owner' };
    /** The worker that holds this claim may still be running when the User is erased. */
    const beginImport = async () => {
      await database.sql()`insert into profile_picture_imports (profile_id, source_url, next_attempt_at)
        values ('owner', 'https://img.clerk.com/private', ${now.toISOString()})`;
      const job = await imports((store) => store.claim('owner', now, 60_000));
      if (!job) throw new Error('fixture claim missing');
      const begun = await attachments((service) => service.beginImport(job));
      if (begun.kind !== 'attachment') throw new Error(begun.kind);
      return { job, attachment: begun.attachment };
    };

    it('withdraws an import whose Asset was never requested', async () => {
      const { attachment } = await beginImport();
      await erase();
      expect(await rowsMentioning('owner')).toEqual({
        profile_erasures: 1,
        erasure_commands: 2,
        outbox_events: 1,
      });
      expect(await rowsMentioning('img.clerk.com')).toEqual({});
      expect(await rowsMentioning(attachment.id)).toEqual({});
      expect(await claimPublications()).toEqual([]);
    });

    it('deletes the Asset that Asset creates after the erasure', async () => {
      const { attachment } = await beginImport();
      await publishAll();
      await erase();
      expect(await result(attachment, 'create', 'created')).toBe('applied');
      expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
      expect(await result(attachment, 'delete', 'deleted')).toBe('applied');
      expect(await rowsMentioning(attachment.id)).toEqual({});
    });

    it('deletes the Asset it created and gives its running worker nothing to finish', async () => {
      const { job, attachment } = await beginImport();
      await publishAll();
      await result(attachment, 'create', 'created');
      const source = { candidateId: 'candidate', intentId: attachment.id };
      await attachments((service) => service.expectSource(owner, attachment.id, source));

      await erase();

      expect(await rowsMentioning('owner')).toEqual({
        profile_erasures: 1,
        erasure_commands: 2,
        outbox_events: 1,
      });
      expect(await publishAll()).toMatchObject([deletionOf(attachment)]);
      expect(await attachments((service) => service.beginImport(job))).toEqual({
        kind: 'conflict',
      });
      expect(
        await attachments((service) => service.expectSource(owner, attachment.id, source))
      ).toEqual({ kind: 'unavailable' });
      await attachments((service) =>
        service.sourceAccepted({
          assetId: 'asset-1',
          ...source,
          sourceId: 'source',
          defaultSourceId: 'source',
          initialAnalysisSourceId: 'source',
          occurrenceId: 'accepted',
        })
      );
      await imports((store) => store.reschedule(job, { at: now, attempts: 1, retrying: true }));
      await imports((store) => store.end(job));
      expect(await imports((store) => store.due(new Date(now.getTime() + 120_000)))).toEqual([]);
      expect(await create('owner', 'ada', 'https://img.clerk.com/private')).toBeNull();
      expect(await rowsMentioning('owner')).toEqual({
        profile_erasures: 1,
        erasure_commands: 2,
        outbox_events: 1,
      });
      expect(await result(attachment, 'delete', 'deleted')).toBe('applied');
      expect(await rowsMentioning(attachment.id)).toEqual({});
    });
  });
});
