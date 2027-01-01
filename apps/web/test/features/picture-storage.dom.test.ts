import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PictureRegion } from '@/features/picture-editor';
import { pictureStorage } from '@/features/picture-editor/adapters/storage';
import type { Profile } from '@/lib/api/user';
import { drivenAdapterUnitTests } from '../helpers/tags';

const profile: Profile = {
  id: 'user_ada',
  handle: 'ada',
  displayName: 'Ada',
  biographyMarkdown: '',
  pictureAssetId: 'asset_one',
  pictureImportStatus: 'complete',
  version: 4,
  pictureUploadLimits: { maxBytes: 5242880, maxPixels: 16000000, maxDecodedBytes: 536870912 },
  createdAt: '2026-07-12T12:00:00.000Z',
  updatedAt: '2026-07-12T12:00:00.000Z',
};
const asset = { assetId: 'asset_one', sourceSetRevision: '9007199254740993' };
const picture = new Blob(['picture'], { type: 'image/webp' });
const tokenProvider = async () => 'token';

interface Call {
  route: string;
  headers: Headers;
  body: unknown;
}
type Answer = { status?: number; body?: unknown } | Error;

/** Answers each `METHOD path` with its responses in order, repeating the last one. */
function serve(routes: Record<string, Answer | Answer[]>) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const route = `${init.method ?? 'GET'} ${url}`;
    calls.push({ route, headers: new Headers(init.headers), body: init.body });
    const answers = routes[route];
    if (!answers) throw new Error(`Unexpected request: ${route}`);
    const earlier = calls.filter((call) => call.route === route).length - 1;
    const answer = Array.isArray(answers)
      ? answers[Math.min(earlier, answers.length - 1)]
      : answers;
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200 });
  });
  return { calls, routes: () => calls.map(({ route }) => route) };
}
const problem = (status: number, reason: string) => ({
  status,
  body: { type: `https://wallpaperdb.test/problems/${reason}.md` },
});
const candidate = (status: string) => ({ body: { candidateId: 'candidate/1', status } });

const candidates = '/asset/assets/asset_one/source-candidates';
const replacing = {
  [`POST ${candidates}`]: candidate('awaiting-bytes'),
  [`PUT ${candidates}/candidate%2F1/bytes`]: candidate('ready'),
  [`POST ${candidates}/candidate%2F1/accept`]: candidate('accepted'),
  [`DELETE ${candidates}/candidate%2F1`]: candidate('cancelled'),
  'POST /user/profile/me/ensure': { body: profile },
};

function save(options: { attach?: boolean; region?: PictureRegion; signal?: AbortSignal } = {}) {
  return pictureStorage.save({
    picture,
    region: options.region,
    expectedVersion: 4,
    asset: options.attach ? null : asset,
    profile: options.attach ? { ...profile, pictureAssetId: null } : profile,
    tokenProvider,
    signal: options.signal ?? new AbortController().signal,
    onCommit: () => undefined,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('picture policy', drivenAdapterUnitTests, () => {
  const policy = {
    policy: {
      admission: {
        maxBytes: 1234,
        squareSize: 256,
        sourceModels: [
          'sdr-webp',
          'animated-sdr-webp',
          'hdr-pq-avif',
          'animated-hdr-pq-avif',
          'hdr-future',
        ],
      },
      temporaryInput: { maxBytes: 5678 },
    },
    animation: { maxFrames: 10000, maxPixels: 50000000 },
    temporaryInput: {
      maxPixels: 9012,
      maxGainMapPixels: 3456,
      animation: { maxFrames: 95, maxPixels: 25000000 },
    },
    revision: '7',
  };

  it('takes every limit from Asset', async () => {
    const server = serve({ 'GET /asset/asset-types/picture/policy': { body: policy } });
    await expect(pictureStorage.policy({ tokenProvider })).resolves.toMatchObject({
      output: { width: 256, height: 256 },
      maxOutputBytes: 1234,
      // Models this editor cannot frame are left out.
      temporaryInput: {
        models: ['pq-avif', 'animated-pq-avif'],
        formats: ['image/avif'],
        maxBytes: 5678,
        maxPixels: 9012,
        maxGainMapPixels: 3456,
        animation: { maxFrames: 95, maxPixels: 25000000 },
      },
      // 762 frames of 256x256 fit in 50 million pixels.
      animation: { available: true, maxFrames: 762 },
    });
    expect(server.calls[0].headers.get('Authorization')).toBe('Bearer token');
  });

  it('takes the frame limit itself when it is the lower one', async () => {
    serve({
      'GET /asset/asset-types/picture/policy': {
        body: { ...policy, animation: { maxFrames: 100, maxPixels: 50000000 } },
      },
    });
    await expect(pictureStorage.policy({ tokenProvider })).resolves.toMatchObject({
      animation: { maxFrames: 100 },
    });
  });

  it('accepts no HDR when Asset does not admit it', async () => {
    const admission = { ...policy.policy.admission, sourceModels: ['sdr-webp'] };
    serve({
      'GET /asset/asset-types/picture/policy': {
        body: { ...policy, policy: { ...policy.policy, admission } },
      },
    });
    await expect(pictureStorage.policy({ tokenProvider })).resolves.toMatchObject({
      temporaryInput: { models: [], formats: [] },
    });
  });

  it('leaves out animated HDR when Asset admits only still HDR', async () => {
    const sourceModels = ['sdr-webp', 'animated-sdr-webp', 'hdr-pq-avif', 'hdr-hlg-avif'];
    const admission = { ...policy.policy.admission, sourceModels };
    serve({
      'GET /asset/asset-types/picture/policy': {
        body: { ...policy, policy: { ...policy.policy, admission } },
      },
    });
    const { temporaryInput } = await pictureStorage.policy({ tokenProvider });
    expect(temporaryInput.models).toEqual(['pq-avif', 'hlg-avif']);
  });

  it('takes HDR JPEG photos from phones when Asset admits their gain maps', async () => {
    const offered = async (...gainMaps: string[]) => {
      const admission = { ...policy.policy.admission, sourceModels: ['sdr-webp', ...gainMaps] };
      serve({
        'GET /asset/asset-types/picture/policy': {
          body: { ...policy, policy: { ...policy.policy, admission } },
        },
      });
      return (await pictureStorage.policy({ tokenProvider })).temporaryInput;
    };
    expect(
      await offered(
        'gain-map-iso-jpeg',
        'gain-map-ultra-hdr-jpeg',
        'gain-map-apple-jpeg',
        'gain-map-apple-maker-note-jpeg'
      )
    ).toMatchObject({
      models: ['android-gain-map-jpeg', 'new-apple-gain-map-jpeg', 'old-apple-gain-map-jpeg'],
      formats: ['image/jpeg'],
    });
    expect(await offered('gain-map-iso-jpeg', 'gain-map-apple-jpeg')).toMatchObject({
      models: ['android-gain-map-jpeg', 'new-apple-gain-map-jpeg'],
    });
  });

  it('turns animation off when Asset does not admit it', async () => {
    const admission = { ...policy.policy.admission, sourceModels: ['sdr-webp'] };
    serve({
      'GET /asset/asset-types/picture/policy': {
        body: { ...policy, policy: { ...policy.policy, admission } },
      },
    });
    await expect(pictureStorage.policy({ tokenProvider })).resolves.toMatchObject({
      animation: { available: false },
    });
  });

  it.each([
    null,
    {},
    { ...policy, animation: undefined },
    { ...policy, temporaryInput: undefined },
    { ...policy, temporaryInput: { ...policy.temporaryInput, animation: undefined } },
    { ...policy, temporaryInput: { ...policy.temporaryInput, maxGainMapPixels: undefined } },
    {
      ...policy,
      temporaryInput: { ...policy.temporaryInput, animation: { maxFrames: 0, maxPixels: 10 } },
    },
    { ...policy, animation: { maxFrames: 10, maxPixels: 0 } },
    { ...policy, policy: { ...policy.policy, temporaryInput: undefined } },
    {
      ...policy,
      policy: { ...policy.policy, admission: { ...policy.policy.admission, maxBytes: 0 } },
    },
    {
      ...policy,
      policy: { ...policy.policy, admission: { ...policy.policy.admission, squareSize: '512' } },
    },
    {
      ...policy,
      policy: { ...policy.policy, admission: { ...policy.policy.admission, sourceModels: [] } },
    },
  ])('refuses an incomplete policy instead of inventing limits: %j', async (body) => {
    serve({ 'GET /asset/asset-types/picture/policy': { body } });
    await expect(pictureStorage.policy({ tokenProvider })).rejects.toMatchObject({
      kind: 'unavailable',
    });
  });

  it('asks for a new sign-in without a token', async () => {
    const server = serve({});
    await expect(pictureStorage.policy({ tokenProvider: async () => null })).rejects.toThrow(
      'Sign in again'
    );
    expect(server.calls).toEqual([]);
  });
});

describe('saved picture', drivenAdapterUnitTests, () => {
  it('reads the revision that a replacement has to match', async () => {
    serve({
      'GET /asset/assets/asset_one/sources': {
        body: { sourceSetRevision: '9007199254740993', candidates: [] },
      },
    });
    await expect(pictureStorage.asset('asset_one', { tokenProvider })).resolves.toEqual(asset);
  });

  it('reports an Asset that no longer exists', async () => {
    serve({ 'GET /asset/assets/asset_one/sources': { status: 404 } });
    await expect(pictureStorage.asset('asset_one', { tokenProvider })).rejects.toMatchObject({
      kind: 'missing',
    });
  });
});

describe('saving a picture', drivenAdapterUnitTests, () => {
  it('replaces the whole Source set at the revision the edit started from', async () => {
    const server = serve(replacing);
    await expect(save()).resolves.toMatchObject({ pictureAssetId: 'asset_one', version: 4 });
    expect(server.routes()).toEqual([
      `POST ${candidates}`,
      `PUT ${candidates}/candidate%2F1/bytes`,
      `POST ${candidates}/candidate%2F1/accept`,
      'POST /user/profile/me/ensure',
    ]);
    const intent = JSON.stringify({
      operation: 'replace-set',
      expectedSourceSetRevision: '9007199254740993',
    });
    const [propose, upload, accept] = server.calls;
    expect(propose.body).toBe(intent);
    expect(propose.headers.get('Idempotency-Key')).toBeTruthy();
    expect(upload.body).toBe(picture);
    expect(upload.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(accept.body).toBe(intent);
    expect(accept.headers.get('X-Correlation-Id')).toBeTruthy();
  });

  it('attaches a first picture through User and names the same Source to both services', async () => {
    const attachments = '/user/profile/me/picture-attachments';
    const attachment = (state: string, assetId: string | null = 'asset_one') => ({
      body: { attachmentId: 'attachment_1', state, assetId },
    });
    const server = serve({
      ...replacing,
      [`POST ${attachments}`]: attachment('creating-asset', null),
      [`GET ${attachments}/attachment_1`]: [
        attachment('awaiting-source'),
        attachment('accepting-source'),
        attachment('attached'),
      ],
      [`PUT ${attachments}/attachment_1/first-source`]: attachment('accepting-source'),
    });
    await expect(save({ attach: true })).resolves.toMatchObject({ pictureAssetId: 'asset_one' });
    const sent = (route: string) => server.calls.find((call) => call.route === route);
    expect(sent(`POST ${attachments}`)?.body).toBe(JSON.stringify({ expectedVersion: 4 }));
    const source = JSON.parse(String(sent(`PUT ${attachments}/attachment_1/first-source`)?.body));
    expect(source).toEqual({
      candidateId: 'candidate/1',
      intentId: sent(`POST ${candidates}/candidate%2F1/accept`)?.headers.get('X-Correlation-Id'),
    });
  });

  it.each([
    { reason: 'source-set-conflict', status: 409, kind: 'conflict' },
    { reason: 'encoded-size-limit', status: 413, kind: 'rejected' },
    { reason: 'unsupported-source', status: 422, kind: 'rejected' },
    { reason: 'not-found', status: 404, kind: 'missing' },
    { reason: 'unavailable', status: 503, kind: 'unavailable' },
  ])('reports $status $reason as $kind and withdraws the upload', async (failure) => {
    const server = serve({
      ...replacing,
      [`PUT ${candidates}/candidate%2F1/bytes`]: problem(failure.status, failure.reason),
    });
    await expect(save()).rejects.toMatchObject({ kind: failure.kind });
    expect(server.routes().at(-1)).toBe(`DELETE ${candidates}/candidate%2F1`);
  });

  it.each(['candidate-not-ready', 'candidate-expired'])(
    'does not blame the picture when its save ended before acceptance (%s)',
    async (reason) => {
      serve({
        ...replacing,
        [`POST ${candidates}/candidate%2F1/accept`]: problem(422, reason),
      });
      await expect(save()).rejects.toMatchObject({ kind: 'unavailable' });
    }
  );

  it('withdraws unfinished uploads when Asset allows no more', async () => {
    const server = serve({
      ...replacing,
      [`POST ${candidates}`]: [problem(409, 'candidate-count-limit'), candidate('awaiting-bytes')],
      'GET /asset/assets/asset_one/sources': {
        body: {
          sourceSetRevision: '1',
          candidates: [
            { candidateId: 'left', status: 'ready' },
            { candidateId: 'saved', status: 'accepted' },
          ],
        },
      },
      [`DELETE ${candidates}/left`]: candidate('cancelled'),
    });
    await save();
    expect(server.routes()).toContain(`DELETE ${candidates}/left`);
    expect(server.routes()).not.toContain(`DELETE ${candidates}/saved`);
  });

  it('treats a refused withdrawal as proof that the picture was saved', async () => {
    serve({
      ...replacing,
      [`POST ${candidates}/candidate%2F1/accept`]: new TypeError('Network lost'),
      [`DELETE ${candidates}/candidate%2F1`]: problem(409, 'already-accepted'),
    });
    await expect(save()).resolves.toMatchObject({ pictureAssetId: 'asset_one' });
  });

  it('stops the upload when cancelled', async () => {
    const cancel = new AbortController();
    const server = serve(replacing);
    const upstream = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/bytes')) {
        cancel.abort();
        init.signal?.throwIfAborted();
      }
      return upstream(url, init);
    });
    await expect(save({ signal: cancel.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(server.routes()).toEqual([`POST ${candidates}`, `DELETE ${candidates}/candidate%2F1`]);
  });

  it('succeeds with the expected Profile when only its refresh fails', async () => {
    serve({ ...replacing, 'POST /user/profile/me/ensure': { status: 503 } });
    await expect(save()).resolves.toEqual(profile);
  });

  it('reports a conflict when the Profile already shows another picture', async () => {
    serve({
      ...replacing,
      'POST /user/profile/me/ensure': { body: { ...profile, pictureAssetId: 'asset_two' } },
    });
    await expect(save()).rejects.toMatchObject({ kind: 'conflict' });
  });
});

describe('saving a picture that Asset crops', drivenAdapterUnitTests, () => {
  const region = { x: 0.25, y: 0, width: 0.5, height: 1 };
  const original = `PUT ${candidates}/candidate%2F1/temporary-picture`;
  const crop = `POST ${candidates}/candidate%2F1/crop`;
  const cropping = {
    ...replacing,
    [original]: candidate('awaiting-crop'),
    [crop]: candidate('ready'),
  };

  it('sends the original once and then only the region', async () => {
    const server = serve(cropping);
    await expect(save({ region })).resolves.toMatchObject({ pictureAssetId: 'asset_one' });
    expect(server.routes()).toEqual([
      `POST ${candidates}`,
      original,
      crop,
      `POST ${candidates}/candidate%2F1/accept`,
      'POST /user/profile/me/ensure',
    ]);
    expect(server.calls[1].body).toBe(picture);
    expect(server.calls[1].headers.get('Content-Type')).toBe('application/octet-stream');
    expect(server.calls[2].body).toBe(JSON.stringify(region));
  });

  it.each([
    {
      name: 'busy processing',
      routes: { [crop]: problem(503, 'processing-busy') },
      kind: 'unavailable',
      message: 'Other pictures are being processed',
    },
    {
      name: 'processing that takes too long',
      routes: { [crop]: problem(503, 'processing-timeout') },
      kind: 'unavailable',
      message: 'Choose a smaller picture or a shorter animation',
    },
    {
      name: 'a crop that is too large',
      routes: {
        [crop]: {
          body: {
            candidateId: 'candidate/1',
            status: 'rejected',
            reason: 'encoded-size-limit',
          },
        },
      },
      kind: 'rejected',
      message: 'shorter or less detailed animation',
    },
    {
      name: 'an upload that is cut off',
      routes: { [original]: new TypeError('Failed to fetch') },
      kind: 'unavailable',
      message: 'connection was lost or is too slow',
    },
    {
      name: 'an upload that takes too long',
      routes: { [original]: { status: 408 } },
      kind: 'unavailable',
      message: 'connection was lost or is too slow',
    },
    {
      name: 'an outage',
      routes: { [crop]: problem(503, 'service-unavailable') },
      kind: 'unavailable',
      message: 'temporarily unavailable',
    },
  ])('explains $name and withdraws the original', async ({ routes, kind, message }) => {
    const server = serve({ ...cropping, ...routes });
    await expect(save({ region })).rejects.toMatchObject({
      kind,
      message: expect.stringContaining(message),
    });
    expect(server.routes().at(-1)).toBe(`DELETE ${candidates}/candidate%2F1`);
  });

  it('makes room by withdrawing a picture that still waits for its crop', async () => {
    const server = serve({
      ...cropping,
      [`POST ${candidates}`]: [problem(409, 'candidate-count-limit'), candidate('awaiting-bytes')],
      'GET /asset/assets/asset_one/sources': {
        body: {
          sourceSetRevision: '1',
          candidates: [{ candidateId: 'left', status: 'awaiting-crop' }],
        },
      },
      [`DELETE ${candidates}/left`]: candidate('cancelled'),
    });
    await save({ region });
    expect(server.routes()).toContain(`DELETE ${candidates}/left`);
  });
});
