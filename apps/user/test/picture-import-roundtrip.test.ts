import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { startAttachmentStack } from './helpers/attachment-stack.js';
import { serviceCompositionTests } from './helpers/tags.js';

const bucket = 'picture-import-roundtrip';
const clerkHost = 'https://img.clerk.com/';
type Step = 'download' | 'upload' | 'accept';
type Fault = (step: Step, proceed: () => Promise<unknown>) => Promise<'answer' | 'drop'>;

let stack: Awaited<ReturnType<typeof startAttachmentStack>>;
let user: FastifyInstance;
let clerkPicture: Buffer;
/** What goes wrong for one owner's import. An absent fault lets every step pass. */
const faults = new Map<string, Fault>();
const steps = new Map<string, Step[]>();
const passing: Fault = async (_step, proceed) => {
  await proceed();
  return 'answer';
};
async function perform(owner: string, step: Step, proceed: () => Promise<unknown>) {
  steps.set(owner, [...(steps.get(owner) ?? []), step]);
  return (faults.get(owner) ?? passing)(step, proceed);
}

/** Stands between User and Asset, as the network does. */
const network = createServer((request, response) => {
  void forward(request, response).catch(() => response.destroy());
});
async function forward(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const headers = Object.entries(request.headers).flatMap(([name, value]): [string, string][] =>
    typeof value === 'string' && !['connection', 'content-length', 'host'].includes(name)
      ? [[name, value]]
      : []
  );
  const owner = String(request.headers['x-owner-subject']);
  let answer: Response | undefined;
  const outcome = await perform(owner, request.method === 'PUT' ? 'upload' : 'accept', async () => {
    answer = await fetch(new URL(request.url ?? '', stack.assetUrl), {
      method: request.method,
      headers,
      ...(chunks.length ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
    });
  });
  if (outcome === 'drop' || !answer) {
    response.destroy();
    return;
  }
  response.writeHead(answer.status, { 'content-type': 'application/json' });
  response.end(Buffer.from(await answer.arrayBuffer()));
}

const startUser = () =>
  createApp(stack.config, {
    shutdownTimeoutMs: 1,
    identities: {
      getIdentity: (profileId) =>
        Effect.succeed({
          displayName: 'Picture Owner',
          firstName: null,
          lastName: null,
          imageUrl: `${clerkHost}${profileId}`,
        }),
    },
  });
const webp = (background: string) =>
  sharp({ create: { width: 512, height: 512, channels: 3, background } })
    .webp()
    .toBuffer();

beforeAll(async () => {
  clerkPicture = await sharp({
    create: { width: 300, height: 200, channels: 3, background: '#336699' },
  })
    .png()
    .toBuffer();
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(clerkHost)) return realFetch(input, init);
    const outcome = await Promise.race([
      perform(url.slice(clerkHost.length), 'download', async () => undefined),
      new Promise<never>((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')))
      ),
    ]);
    if (outcome === 'drop') throw new TypeError('Clerk is unavailable');
    return new Response(new Uint8Array(clerkPicture));
  });
  network.listen(0, '127.0.0.1');
  await once(network, 'listening');
  const address = network.address();
  if (!address || typeof address === 'string') throw new Error('Missing network address');
  stack = await startAttachmentStack({
    bucket,
    operatorNotification: { url: 'http://127.0.0.1:1/events', token: 'unused' },
  });
  stack.config.assetServiceUrl = `http://127.0.0.1:${address.port}`;
  await stack.control('start-confirmations');
  user = await startUser();
}, 60000);
afterAll(async () => {
  try {
    await user?.close();
    network.closeAllConnections();
    network.close();
  } finally {
    vi.restoreAllMocks();
    await stack?.close();
  }
});

interface Profile {
  readonly version: number;
  readonly pictureAssetId: string | null;
  readonly pictureImportStatus: string;
}
const session = (owner: string) => ({
  authorization: `Bearer ${Buffer.from(JSON.stringify({ id: owner })).toString('base64')}`,
});
async function call(
  owner: string,
  method: 'POST' | 'DELETE' | 'PATCH' | 'PUT',
  url: string,
  payload?: object,
  headers: Record<string, string> = {}
) {
  const response = await user.inject({
    method,
    url,
    headers: { ...session(owner), ...headers },
    ...(payload ? { payload } : {}),
  });
  if (response.statusCode >= 300)
    throw new Error(`${method} ${url}: ${response.statusCode} ${response.body}`);
  return response;
}
const profileOf = async (owner: string) =>
  (await call(owner, 'POST', '/profile/me/ensure')).json<Profile>();
const until = <A>(get: () => Promise<A>, ready: (value: A) => void) =>
  vi.waitFor(
    async () => {
      const value = await get();
      ready(value);
      return value;
    },
    { timeout: 20000, interval: 50 }
  );
const imported = (owner: string) =>
  until(
    () => profileOf(owner),
    (profile) =>
      expect(profile).toMatchObject({
        pictureImportStatus: 'complete',
        pictureAssetId: expect.stringMatching(/^asset_/),
      })
  );
const liveAssets = async (owner: string) =>
  (
    await stack.assetPool.query<{ id: string }>(
      'select id from owned_assets where owner_subject = $1 and deleted_at is null',
      [owner]
    )
  ).rows.map((row) => row.id);
const oldStorage = async (owner: string) =>
  (
    await stack.userPool.query('select id from profile_picture_assets where profile_id = $1', [
      owner,
    ])
  ).rows;
/** Attachments with a command that Asset has not answered. */
const unsettled = async (owner: string) =>
  (
    await stack.userPool.query(
      `select id from picture_attachment_intents where profile_id = $1 and
        (state->>'deletion' = 'pending' or
          (asset_id is null and state->>'state' not in ('attached', 'failed')))`,
      [owner]
    )
  ).rows;
/** Waits until Asset handled every command, so a late one cannot go unnoticed. */
const onlyAssets = (owner: string, expected: readonly (string | null)[]) =>
  until(
    async () => ({ live: await liveAssets(owner), unsettled: await unsettled(owner) }),
    (assets) => expect(assets).toEqual({ live: expected, unsettled: [] })
  );
const asOwner = async (owner: string, method: string, path: string, body?: object | Buffer) => {
  const response = await fetch(new URL(path, stack.assetUrl), {
    method,
    headers: {
      authorization: `Bearer ${owner}`,
      ...(body
        ? {
            'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json',
          }
        : {}),
      'idempotency-key': 'manual',
      'x-correlation-id': 'manual',
    },
    ...(body ? { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
  return response;
};
/** Uploads a Source the way the browser does. */
async function uploadAs(
  owner: string,
  assetId: string,
  intent: { operation: 'add' | 'replace-set'; expectedSourceSetRevision: string },
  picture: Buffer,
  ready: (candidateId: string) => Promise<unknown> = async () => undefined
) {
  const candidates = `/assets/${assetId}/source-candidates`;
  const { candidateId } = z
    .object({ candidateId: z.string() })
    .parse(await (await asOwner(owner, 'POST', candidates, intent)).json());
  await asOwner(owner, 'PUT', `${candidates}/${candidateId}/bytes`, picture);
  await ready(candidateId);
  await asOwner(owner, 'POST', `${candidates}/${candidateId}/accept`, intent);
}
const currentPicture = async (owner: string, assetId: string) => {
  const { defaultSourceId } = z
    .object({ defaultSourceId: z.string() })
    .parse(await (await asOwner(owner, 'GET', `/assets/${assetId}/sources`)).json());
  const path = `/assets/${assetId}/sources/${defaultSourceId}/original`;
  return Buffer.from(await (await asOwner(owner, 'GET', path)).arrayBuffer());
};
/** Attaches a manual upload from start to finish. */
async function attachManually(owner: string, version: number) {
  const picture = await webp('#993333');
  const { attachmentId } = (
    await call(
      owner,
      'POST',
      '/profile/me/picture-attachments',
      { expectedVersion: version },
      { 'idempotency-key': 'manual' }
    )
  ).json();
  const url = `/profile/me/picture-attachments/${attachmentId}`;
  const status = async () => (await user.inject({ url, headers: session(owner) })).json();
  const { assetId } = await until(status, (attachment) =>
    expect(attachment.state).toBe('awaiting-source')
  );
  return {
    assetId,
    finish: async () => {
      await uploadAs(
        owner,
        assetId,
        { operation: 'add', expectedSourceSetRevision: '0' },
        picture,
        (candidateId) =>
          call(owner, 'PUT', `${url}/first-source`, { candidateId, intentId: 'manual' })
      );
      await until(status, (attachment) => expect(attachment.state).toBe('attached'));
      expect(await currentPicture(owner, assetId)).toEqual(picture);
    },
  };
}
/** Holds one step of an owner's import until the test releases it. */
function hold(owner: string, held: Step, when: 'before' | 'after') {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = () => {};
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  faults.set(owner, async (step, proceed) => {
    if (step !== held) return passing(step, proceed);
    if (when === 'after') await proceed();
    reached();
    await released;
    if (when === 'before') await proceed();
    return 'answer';
  });
  return {
    waiting,
    release: () => {
      faults.delete(owner);
      release();
    },
  };
}
const points = [
  { step: 'download', when: 'before' },
  { step: 'upload', when: 'before' },
  { step: 'upload', when: 'after' },
  { step: 'accept', when: 'before' },
] as const;

describe('Importing a Clerk picture into Asset', {
  ...serviceCompositionTests,
  timeout: 45000,
}, () => {
  it('gives a new user their Clerk picture, which they can replace and remove', async () => {
    const owner = 'new-user';
    const created = await profileOf(owner);
    expect(created).toMatchObject({ pictureAssetId: null, pictureImportStatus: 'pending' });
    const { pictureAssetId, version } = await imported(owner);
    if (!pictureAssetId) throw new Error('Missing picture');
    expect(version).toBe(created.version + 1);
    expect(steps.get(owner)).toEqual(['download', 'upload', 'accept']);
    const picture = await currentPicture(owner, pictureAssetId);
    expect(await sharp(picture).metadata()).toMatchObject({
      format: 'webp',
      width: 512,
      height: 512,
    });
    const events = await stack.userPool.query(
      "select payload->'change' as change from outbox_events where aggregate_id = $1 and payload->'change'->>'type' = 'picture-changed'",
      [owner]
    );
    expect(events.rows).toMatchObject([
      { change: { source: 'clerk-import', before: null, after: pictureAssetId, asset: null } },
    ]);

    const replacement = await webp('#339933');
    await uploadAs(
      owner,
      pictureAssetId,
      { operation: 'replace-set', expectedSourceSetRevision: '1' },
      replacement
    );
    expect(await currentPicture(owner, pictureAssetId)).toEqual(replacement);
    await call(owner, 'DELETE', '/profile/me/picture', { expectedVersion: version });
    expect(await profileOf(owner)).toMatchObject({ pictureAssetId: null });
    await onlyAssets(owner, []);
    expect(await oldStorage(owner)).toEqual([]);
  });

  it('completes after Clerk and Asset recover, without delaying the Profile', async () => {
    const owner = 'outage';
    const refused = new Set<Step>(['download']);
    faults.set(owner, async (step, proceed) =>
      refused.has(step) ? 'drop' : passing(step, proceed)
    );
    await stack.control('stop-commands');
    try {
      expect(await profileOf(owner)).toMatchObject({ pictureImportStatus: 'pending', version: 1 });
      await until(
        () => unsettled(owner),
        (attachments) => expect(attachments).toHaveLength(1)
      );
    } finally {
      await stack.control('start-commands');
    }
    /** Skips the growing delay between attempts. */
    const retryNow = () =>
      stack.userPool.query(
        'update profile_picture_imports set next_attempt_at = now() where profile_id = $1 and lease_until is null',
        [owner]
      );
    const retried = (step: Step) =>
      until(
        async () => {
          await retryNow();
          return (steps.get(owner) ?? []).filter((seen) => seen === step).length;
        },
        (count) => expect(count).toBeGreaterThan(1)
      );
    await retried('download');
    refused.add('upload');
    refused.delete('download');
    await retried('upload');
    expect(await profileOf(owner)).toMatchObject({
      pictureAssetId: null,
      pictureImportStatus: 'retrying',
      version: 1,
    });
    faults.delete(owner);
    await retryNow();
    const { pictureAssetId } = await imported(owner);
    await onlyAssets(owner, [pictureAssetId]);
    expect(await oldStorage(owner)).toEqual([]);
  });

  it.each([...points, { step: 'accept', when: 'after' } as const])(
    'ends with one Asset after a crash $when the $step step',
    async ({ step, when }) => {
      const owner = `crash-${when}-${step}`;
      const held = hold(owner, step, when);
      await profileOf(owner);
      await held.waiting;
      await user.close();
      held.release();
      // The crashed worker still holds its lease; its expiry lets another one continue.
      await stack.userPool.query(
        'update profile_picture_imports set lease_until = now() where profile_id = $1 and lease_until is not null',
        [owner]
      );
      user = await startUser();
      const { pictureAssetId, version } = await imported(owner);
      expect(version).toBe(2);
      await onlyAssets(owner, [pictureAssetId]);
      const sources = await stack.assetPool.query(
        'select id from immutable_sources where asset_id = $1',
        [pictureAssetId]
      );
      expect(sources.rows).toHaveLength(1);
      expect(await oldStorage(owner)).toEqual([]);
    }
  );

  describe.each(points)('while the import waits $when the $step step', ({ step, when }) => {
    it('keeps a manual upload', async () => {
      const owner = `upload-${when}-${step}`;
      const held = hold(owner, step, when);
      const { version } = await profileOf(owner);
      await held.waiting;
      const manual = await attachManually(owner, version);
      expect(await profileOf(owner)).toMatchObject({ pictureImportStatus: 'complete' });
      held.release();
      await manual.finish();
      await onlyAssets(owner, [manual.assetId]);
      expect(await profileOf(owner)).toMatchObject({
        pictureAssetId: manual.assetId,
        version: version + 1,
      });
    });

    it('keeps a manual removal', async () => {
      const owner = `remove-${when}-${step}`;
      const held = hold(owner, step, when);
      const { version } = await profileOf(owner);
      await held.waiting;
      await call(owner, 'DELETE', '/profile/me/picture', { expectedVersion: version });
      held.release();
      await onlyAssets(owner, []);
      expect(await profileOf(owner)).toMatchObject({
        pictureAssetId: null,
        pictureImportStatus: 'complete',
        version: version + 1,
      });
    });
  });

  it('keeps a manual removal made before the import or after it', async () => {
    const early = 'removed-early';
    const { version } = await profileOf(early);
    await call(early, 'DELETE', '/profile/me/picture', { expectedVersion: version });
    const late = 'removed-late';
    await profileOf(late);
    const attached = await imported(late);
    await call(late, 'DELETE', '/profile/me/picture', { expectedVersion: attached.version });
    for (const owner of [early, late]) {
      await onlyAssets(owner, []);
      expect(await profileOf(owner)).toMatchObject({
        pictureAssetId: null,
        pictureImportStatus: 'complete',
      });
    }
  });
});
