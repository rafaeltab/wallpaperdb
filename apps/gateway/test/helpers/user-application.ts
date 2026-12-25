import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { z } from 'zod';

const marker = 'PROFILE_OWNER_FIXTURE ';
const ready = z.object({ url: z.string().url() });
const ownerProfile = z.object({
  id: z.string(),
  handle: z.string(),
  displayName: z.string(),
  biographyMarkdown: z.string(),
  version: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** The real User application in its own process, so that both applications keep their own
 * dependencies. It ends with its standard input. */
export async function startUserApplication(settings: {
  databaseUrl: string;
  natsUrl: string;
  token: string;
}) {
  const child = spawn(process.execPath, ['dist/compiled/test/fixtures/profile-owner-server.js'], {
    cwd: '../user',
    env: {
      ...process.env,
      PROFILE_OWNER_DATABASE_URL: settings.databaseUrl,
      PROFILE_OWNER_NATS_URL: settings.natsUrl,
      PROFILE_OWNER_BACKFILL_TOKEN: settings.token,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let diagnostic = '';
  child.stderr.on('data', (bytes) => {
    diagnostic = (diagnostic + String(bytes)).slice(-65536);
  });
  const stop = async () => {
    child.stdin.end();
    // biome-ignore lint/plugin/noTestSetTimeout: bounds subprocess teardown with a SIGKILL deadline
    const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000);
    await closed;
    clearTimeout(deadline);
  };
  const announced = async () => {
    for await (const line of createInterface({ input: child.stdout }))
      if (line.startsWith(marker)) return ready.parse(JSON.parse(line.slice(marker.length))).url;
    throw new Error(`User stopped before it was ready: ${diagnostic}`);
  };
  // biome-ignore lint/plugin/noTestSetTimeout: bounds subprocess startup with a SIGKILL deadline
  const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const url = await announced().finally(() => clearTimeout(deadline));
  child.stdout.resume();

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
