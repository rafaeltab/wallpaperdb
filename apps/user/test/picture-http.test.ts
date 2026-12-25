import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { createHttpApp } from '../src/http/index.js';
import { type Profiles, ProfileUnavailable } from '../src/capabilities/profile/index.js';
import { auth, profile, services } from './http-fixture.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const unexpected = () => Effect.die('Unexpected picture command');
const pictureServices = (removePicture: Profiles['removePicture'] = unexpected) =>
  services(unexpected, unexpected, { removePicture });
const config = { nodeEnv: 'test' as const, port: 3009 };

describe('Picture HTTP translation', drivingAdapterUnitTests, () => {
  it('returns 404 for retired picture upload, policy, and availability routes', async () => {
    const app = await createHttpApp(config, pictureServices());
    try {
      expect(
        (await app.inject({ method: 'GET', url: '/profile/me/picture-policy', headers: auth }))
          .statusCode
      ).toBe(404);
      expect(
        (await app.inject({ method: 'PUT', url: '/profile/me/picture', headers: auth })).statusCode
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/internal/profile-pictures/pic_1/availability',
            headers: auth,
          })
        ).statusCode
      ).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('requires owner authentication before removing a picture', async () => {
    const app = await createHttpApp(config, pictureServices());
    try {
      const reply = await app.inject({
        method: 'DELETE',
        url: '/profile/me/picture',
        payload: { expectedVersion: 4 },
      });
      expect(reply.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('passes the authenticated owner and parsed version to removal, stripping caller ownership', async () => {
    const removals: unknown[] = [];
    const app = await createHttpApp(
      config,
      pictureServices((principal, version) => {
        removals.push({ principal, version });
        return Effect.succeed({ _tag: 'Success', profile });
      })
    );
    try {
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: '/profile/me/picture',
            headers: auth,
            payload: { expectedVersion: 7, profileId: 'other_owner' },
          })
        ).statusCode
      ).toBe(200);
      expect(removals).toEqual([{ principal: { profileId: 'user_owner' }, version: 7 }]);
    } finally {
      await app.close();
    }
  });

  it('rejects a malformed version before running the capability', async () => {
    const app = await createHttpApp(config, pictureServices());
    try {
      const invalid = await app.inject({
        method: 'DELETE',
        url: '/profile/me/picture',
        headers: auth,
        payload: { expectedVersion: 0 },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().type).toContain('invalid-picture-command');
    } finally {
      await app.close();
    }
  });

  it('maps stale removal to a conflict and hides technical failure diagnostics', async () => {
    const conflictApp = await createHttpApp(
      config,
      pictureServices(() =>
        Effect.succeed({
          _tag: 'Rejected',
          reason: 'version-conflict',
          message: 'Reload the Profile',
        })
      )
    );
    const failedApp = await createHttpApp(
      config,
      pictureServices(() =>
        Effect.fail(
          new ProfileUnavailable({
            operation: 'transition-profile',
            cause: new Error('PRIVATE_DB_SECRET'),
          })
        )
      )
    );
    try {
      const conflict = await conflictApp.inject({
        method: 'DELETE',
        url: '/profile/me/picture',
        headers: auth,
        payload: { expectedVersion: 4 },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().type).toContain('profile-version-conflict');
      const failed = await failedApp.inject({
        method: 'DELETE',
        url: '/profile/me/picture',
        headers: auth,
        payload: { expectedVersion: 4 },
      });
      expect(failed.statusCode).toBe(500);
      expect(failed.body).not.toContain('PRIVATE_DB_SECRET');
    } finally {
      await conflictApp.close();
      await failedApp.close();
    }
  });
});
