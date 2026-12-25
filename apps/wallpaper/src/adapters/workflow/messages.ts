import {
  DeleteAssetSchema,
  WALLPAPER_DELETED_SUBJECT,
  WallpaperDeletedSchema,
  WallpaperPublishedSchema,
  type WallpaperSnapshot,
  WallpaperSnapshotSchema,
} from '@wallpaperdb/events/schemas';
import type {
  AssetDeletion,
  LiveWallpaper,
  Publication,
  WorkflowTrace,
} from '../../capabilities/creation/index.js';
import type { Removal } from '../../capabilities/deletion/index.js';

const envelope = (id: string, type: string, wallpaperId: string, time: string) => ({
  specversion: '1.0',
  id,
  source: 'https://wallpaperdb/wallpaper',
  type,
  time,
  datacontenttype: 'application/json',
  correlationid: wallpaperId,
});

/** Rows of the workflow outbox. Each destination has its own subject and connection. */
export const assetCreationMessage = (wallpaper: LiveWallpaper, trace?: WorkflowTrace) => ({
  id: wallpaper.creationEventId,
  wallpaperId: wallpaper.id,
  destination: 'asset-create',
  event: {
    ...envelope(
      wallpaper.creationEventId,
      'asset.command.create',
      wallpaper.id,
      wallpaper.createdAt
    ),
    ...trace,
    data: {
      commandId: wallpaper.commandId,
      applicationReference: wallpaper.id,
      assetType: 'wallpaper',
      ownerSubject: wallpaper.owner.subject,
    },
  },
});

export const assetDeletionMessage = (
  { commandId, wallpaperId, assetId }: AssetDeletion,
  trace?: WorkflowTrace
) => {
  const id = `asset-delete:${wallpaperId}`;
  return {
    id,
    wallpaperId,
    destination: 'asset-delete',
    event: {
      ...envelope(id, 'asset.command.delete', wallpaperId, new Date().toISOString()),
      ...trace,
      data: DeleteAssetSchema.parse({ commandId, applicationReference: wallpaperId, assetId }),
    },
  };
};

export const publicationMessage = ({
  id,
  causationId,
  trace,
  publishedAt,
  ...publication
}: Publication) => ({
  id,
  wallpaperId: publication.wallpaperId,
  destination: 'publication',
  event: {
    ...envelope(id, 'wallpaper.published', publication.wallpaperId, publishedAt),
    causationid: causationId,
    causationsource: 'https://wallpaperdb/asset',
    ...trace,
    data: WallpaperPublishedSchema.parse(publication),
  },
});

/** Throws for a published Wallpaper that lacks one of the published facts. */
export const publishedWallpaper = (wallpaper: LiveWallpaper): WallpaperSnapshot =>
  WallpaperSnapshotSchema.parse({
    wallpaperId: wallpaper.id,
    contributorId: wallpaper.owner.subject,
    assetId: wallpaper.assetId,
    firstSourceId: wallpaper.sourceId,
    initialAnalysisSourceId: wallpaper.initialAnalysisSourceId,
    version: wallpaper.version,
    publishedAt: wallpaper.publishedAt,
  });

export const wallpaperDeletedMessage = (
  announcement: NonNullable<Removal['announcement']>,
  deletedAt: string,
  trace?: WorkflowTrace
) => {
  const id = `deleted:${announcement.wallpaperId}`;
  return {
    id,
    wallpaperId: announcement.wallpaperId,
    destination: 'deletion',
    event: {
      ...envelope(id, WALLPAPER_DELETED_SUBJECT, announcement.wallpaperId, deletedAt),
      ...trace,
      data: WallpaperDeletedSchema.parse(announcement),
    },
  };
};
