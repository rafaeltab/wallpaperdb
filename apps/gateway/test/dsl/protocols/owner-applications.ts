import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { type BackfillEntity, registerBackfillRoute } from '@wallpaperdb/backfill';
import Fastify from 'fastify';
import { z } from 'zod';
import { Tally } from './change-signal.js';

const ownerMarker = 'OWNER_FIXTURE ';
const ownerReady = z.object({
  url: z.string().url(),
  /** Where a fixture whose application adds no routes takes its test commands. */
  controlUrl: z.string().url().optional(),
});

/** Runs an owning service's compiled test fixture in its own process, so that both applications
 * keep their own dependencies. It ends with its standard input. */
async function startOwnerProcess(
  app: string,
  fixture: string,
  environment: Record<string, string>
) {
  const child = spawn(process.execPath, [`dist/compiled/test/fixtures/${fixture}.js`], {
    cwd: `../${app}`,
    env: { ...process.env, ...environment },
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
      if (line.startsWith(ownerMarker))
        return ownerReady.parse(JSON.parse(line.slice(ownerMarker.length)));
    throw new Error(`The ${app} service stopped before it was ready: ${diagnostic}`);
  };
  // biome-ignore lint/plugin/noTestSetTimeout: bounds subprocess startup with a SIGKILL deadline
  const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const { url, controlUrl = url } = await announced().finally(() => clearTimeout(deadline));
  child.stdout.resume();
  return { url, controlUrl, stop };
}

/** Asset with its real stores, database and backfill route. */
export async function startAssetApplication(settings: {
  databaseUrl: string;
  natsUrl: string;
  token: string;
}) {
  const { url, controlUrl, stop } = await startOwnerProcess('asset', 'asset-owner-server', {
    ASSET_OWNER_DATABASE_URL: settings.databaseUrl,
    ASSET_OWNER_NATS_URL: settings.natsUrl,
    ASSET_OWNER_BACKFILL_TOKEN: settings.token,
  });
  async function command(path: string, body: object) {
    const response = await fetch(`${controlUrl}/test/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Asset refused ${path}: ${await response.text()}`);
  }
  return {
    url,
    stop,
    /** Gives each new Asset its first Source, which announces the original only. */
    accept: (assetIds: readonly string[]) => command('accept', { assetIds }),
    /** Inspects every Source that waits for it, which announces qualified outputs. */
    inspect: () => command('inspect', {}),
    delete: (assetId: string) => command('delete', { assetId }),
  };
}

export interface MeasuredSource {
  readonly assetId: string;
  readonly sourceId: string;
  readonly image: 'red' | 'dark-red';
}

/** Color Extractor with its real analysis, database, events and backfill route. */
export async function startColorExtractor(settings: {
  databaseUrl: string;
  natsUrl: string;
  token: string;
}) {
  const { url, stop } = await startOwnerProcess('color-extractor', 'colors-owner-server', {
    COLORS_OWNER_DATABASE_URL: settings.databaseUrl,
    COLORS_OWNER_NATS_URL: settings.natsUrl,
    COLORS_OWNER_BACKFILL_TOKEN: settings.token,
  });
  return {
    url,
    stop,
    async measure(sources: readonly MeasuredSource[]) {
      const response = await fetch(`${url}/test/measure`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sources),
      });
      if (!response.ok) throw new Error(`Color Extractor refused: ${await response.text()}`);
    },
  };
}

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

const publishedWallpapers = z.array(
  z.object({
    wallpaperId: z.string(),
    assetId: z.string(),
    initialAnalysisSourceId: z.string(),
    publishedAt: z.string(),
  })
);

/** Wallpaper with its real capabilities, database, backfill route and contributor erasure. */
export async function startWallpaperApplication(settings: {
  databaseUrl: string;
  natsUrl: string;
  token: string;
}) {
  const { url, stop } = await startOwnerProcess('wallpaper', 'wallpaper-owner-server', {
    WALLPAPER_OWNER_DATABASE_URL: settings.databaseUrl,
    WALLPAPER_OWNER_NATS_URL: settings.natsUrl,
    WALLPAPER_OWNER_BACKFILL_TOKEN: settings.token,
  });
  async function command(path: string, body: object) {
    const response = await fetch(`${url}/test/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Wallpaper refused ${path}: ${await response.text()}`);
    return response.json();
  }
  return {
    url,
    stop,
    publish: async (contributorId: string, count: number) =>
      publishedWallpapers.parse(await command('publish', { contributorId, count })),
    /** Sends the events of what an EraseContributor command deleted. */
    sendEvents: () => command('send-events', {}),
    delete: (wallpaperId: string) => command('delete', { wallpaperId }),
  };
}

/** The owners that fill new indices, reduced to backfill routes on one origin. They own nothing but
 * `owned`. */
export async function serveEmptyOwners(owned: Readonly<Record<string, BackfillEntity[]>> = {}) {
  const token = 'gateway-backfill-token-of-more-than-32-characters';
  const app = Fastify();
  for (const collection of ['profiles', 'wallpapers', 'asset-colors', 'asset-capabilities'])
    registerBackfillRoute(app, {
      collection,
      token,
      read: async () => ({ entities: owned[collection] ?? [] }),
    });
  const origin = await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    origin,
    environment: {
      USER_SERVICE_URL: origin,
      WALLPAPER_SERVICE_URL: origin,
      COLOR_EXTRACTOR_SERVICE_URL: origin,
      ASSET_PRIVATE_URL: origin,
      GATEWAY_BACKFILL_SERVICE_TOKEN: token,
    },
    close: () => app.close(),
  };
}

/** Holds an owner's backfill answers back after the owner produced them. */
export async function slowNetwork(owner: string) {
  const network = Fastify();
  let deliver = () => {};
  const delivered = new Promise<void>((resolve) => {
    deliver = resolve;
  });
  const answers = new Tally('owner answers');
  const late: string[] = [];
  network.post('/internal/backfill/:collection', async (request, reply) => {
    const answer = await fetch(`${owner}${request.url}`, {
      method: 'POST',
      headers: {
        authorization: request.headers.authorization ?? '',
        'content-type': 'application/json',
      },
      body: JSON.stringify(request.body),
    });
    const body = await answer.text();
    if (answers.value === 0) reply.raw.once('finish', () => late.push(body));
    answers.add();
    await delivered;
    return reply.code(answer.status).type('application/json').send(body);
  });
  const origin = await network.listen({ port: 0, host: '127.0.0.1' });
  return {
    origin,
    deliver,
    answers,
    /** The first answer, once the reader has received it in full. */
    late: () => late[0],
    close: () => network.close(),
  };
}
