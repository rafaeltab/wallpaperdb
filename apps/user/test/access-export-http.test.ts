import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type AccessExport,
  type AccessExports,
  AccessExportUnavailable,
} from '../src/capabilities/access-export/index.js';
import { profileErased } from '../src/capabilities/profile/index.js';
import { createHttpApp } from '../src/http/index.js';
import { auth, services } from './http-fixture.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const data: AccessExport = {
  exportedAt: new Date('2040-02-01T12:00:00.000Z'),
  profileId: 'user_owner',
  profile: {
    id: 'user_owner',
    displayName: 'Owner',
    handle: 'owner',
    biographyMarkdown: 'Hello',
    version: 3,
    lastHandleChangedAt: new Date('2040-01-10T00:00:00.000Z'),
    createdAt: new Date('2039-01-01T00:00:00.000Z'),
    updatedAt: new Date('2040-01-20T00:00:00.000Z'),
  },
  aliases: [{ handle: 'former', createdAt: '2040-01-10T00:00:00.000Z', expiresAt: null }],
  pictureAssetId: 'asset_picture',
  events: [
    {
      id: 'evt_1',
      type: 'profile.updated',
      occurredAt: '2040-01-20T00:00:00.000Z',
      change: { type: 'biography-changed', before: '', after: 'Hello' },
      profile: { version: 3 },
    },
  ],
  ownedWallpaperIds: ['wlp_1', 'wlp_legacy'],
  wallpapers: [
    {
      wallpaperId: 'wlp_1',
      state: 'published',
      assetId: 'asset_1',
      sourceId: 'source_1',
      createdAt: '2040-01-02T00:00:00.000Z',
    },
  ],
  assets: [
    {
      assetId: 'asset_picture',
      applicationId: 'user',
      assetType: 'picture',
      createdAt: '2040-01-01T00:00:00.000Z',
    },
  ],
};
const application = (exportData: AccessExports['export']) =>
  createHttpApp(
    { nodeEnv: 'test', port: 0 },
    services(() => Effect.die('Unexpected ensure'), undefined, {}, {}, exportData)
  );

describe('access export HTTP adapter', drivingAdapterUnitTests, () => {
  it('returns the authenticated User their own export as an uncached download', async () => {
    const principals: unknown[] = [];
    const app = await application((principal) => {
      principals.push(principal);
      return Effect.succeed({ _tag: 'Exported', data });
    });
    try {
      const response = await app.inject({
        url: '/profile/me/export?profileId=user_other',
        headers: auth,
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['content-disposition']).toBe(
        'attachment; filename="wallpaperdb-export.json"'
      );
      expect(principals).toEqual([{ profileId: 'user_owner' }]);
      expect(response.json()).toEqual({
        exportedAt: '2040-02-01T12:00:00.000Z',
        profileId: 'user_owner',
        profile: {
          id: 'user_owner',
          displayName: 'Owner',
          handle: 'owner',
          biographyMarkdown: 'Hello',
          version: 3,
          lastHandleChangedAt: '2040-01-10T00:00:00.000Z',
          createdAt: '2039-01-01T00:00:00.000Z',
          updatedAt: '2040-01-20T00:00:00.000Z',
        },
        handleAliases: [
          { handle: 'former', createdAt: '2040-01-10T00:00:00.000Z', expiresAt: null },
        ],
        profilePicture: { assetId: 'asset_picture' },
        wallpapers: data.wallpapers,
        wallpaperOwnership: {
          description: expect.stringContaining('is the same Wallpaper'),
          wallpaperIds: ['wlp_1', 'wlp_legacy'],
        },
        assets: data.assets,
        profileEvents: data.events,
      });
    } finally {
      await app.close();
    }
  });

  it('represents a User without a Profile or picture as null', async () => {
    const app = await application(() =>
      Effect.succeed({
        _tag: 'Exported',
        data: { ...data, profile: null, aliases: [], pictureAssetId: null, events: [] },
      })
    );
    try {
      const response = await app.inject({ url: '/profile/me/export', headers: auth });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ profile: null, profilePicture: null });
    } finally {
      await app.close();
    }
  });

  it('refuses an unauthenticated request without exporting', async () => {
    const app = await application(() => Effect.die('Unauthenticated export'));
    try {
      const response = await app.inject({ url: '/profile/me/export' });
      expect(response.statusCode).toBe(401);
      expect(response.headers['content-type']).toContain('application/problem+json');
    } finally {
      await app.close();
    }
  });

  it('answers 410 without data for an erased User', async () => {
    const app = await application(() => Effect.succeed(profileErased()));
    try {
      const response = await app.inject({ url: '/profile/me/export', headers: auth });
      expect(response.statusCode).toBe(410);
      expect(response.headers['content-type']).toContain('application/problem+json');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['content-disposition']).toBeUndefined();
      expect(response.json()).toEqual({
        type: 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/profile-erased.md',
        title: 'Profile erased',
        status: 410,
        detail: 'This Profile has been erased',
        instance: '/profile/me/export',
      });
    } finally {
      await app.close();
    }
  });

  it('answers 503 without partial data or diagnostics when an owner is unavailable', async () => {
    const app = await application(() =>
      Effect.fail(new AccessExportUnavailable({ owner: 'asset', cause: 'private cause' }))
    );
    try {
      const response = await app.inject({ url: '/profile/me/export', headers: auth });
      expect(response.statusCode).toBe(503);
      expect(response.headers['content-type']).toContain('application/problem+json');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['content-disposition']).toBeUndefined();
      expect(response.json()).toEqual({
        type: 'https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/access-export-unavailable.md',
        title: 'Data export unavailable',
        status: 503,
        detail: 'Part of your data could not be read, so no export was created. Try again later.',
      });
    } finally {
      await app.close();
    }
  });
});
