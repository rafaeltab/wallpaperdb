import { z } from 'zod';
import { startOwnerProcess } from './owner-process.js';

const ownerProfile = z.object({
  id: z.string(),
  handle: z.string(),
  displayName: z.string(),
  biographyMarkdown: z.string(),
  version: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** The real User application. */
export async function startUserApplication(settings: {
  databaseUrl: string;
  natsUrl: string;
  token: string;
}) {
  const { url, stop } = await startOwnerProcess('user', 'profile-owner-server', {
    PROFILE_OWNER_DATABASE_URL: settings.databaseUrl,
    PROFILE_OWNER_NATS_URL: settings.natsUrl,
    PROFILE_OWNER_BACKFILL_TOKEN: settings.token,
  });

  /** Sends a command as the signed-in User. */
  async function command(profileId: string, method: string, path: string, body?: object) {
    const identity = Buffer.from(JSON.stringify({ id: profileId })).toString('base64');
    const response = await fetch(`${url}/profile/me${path}`, {
      method,
      headers: {
        authorization: `Bearer ${identity}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`User refused ${method} ${path}: ${await response.text()}`);
    return response.json();
  }
  return {
    url,
    stop,
    ensure: async (id: string) => ownerProfile.parse(await command(id, 'POST', '/ensure')),
    changeHandle: async (id: string, handle: string, expectedVersion: number) =>
      ownerProfile.parse(await command(id, 'PUT', '/handle', { handle, expectedVersion })),
    changeDetails: async (id: string, biographyMarkdown: string, expectedVersion: number) =>
      ownerProfile.parse(await command(id, 'PATCH', '', { biographyMarkdown, expectedVersion })),
    erase: async (id: string) => {
      await command(id, 'POST', '/erasure');
    },
  };
}
