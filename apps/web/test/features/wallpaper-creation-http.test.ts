import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceUnavailableError, SourceIntakeError } from '@/features/wallpaper-creation';
import {
  browserCreationApi,
  browserCreationBatch,
  withdrawSource,
} from '@/features/wallpaper-creation/adapters/http';
import { clearTokenProvider, setTokenProvider } from '@/lib/auth/token-provider';
import { drivenAdapterUnitTests } from '../helpers/tags';

const draft = {
  wallpaperId: 'wallpaper/one',
  createdAt: '2026-01-01T00:00:00.000Z',
  assetId: null,
  sourceId: null,
  state: 'creating-asset',
};

beforeEach(() => {
  setTokenProvider(async () => 'owner-token');
});

afterEach(() => {
  clearTokenProvider();
  vi.unstubAllGlobals();
});

it(
  'creates a Wallpaper with a repeatable idempotency key and preserves pending identities',
  drivenAdapterUnitTests,
  async () => {
    const fetcher = vi.fn(async () => Response.json(draft));
    vi.stubGlobal('fetch', fetcher);
    const signal = new AbortController().signal;
    await expect(browserCreationApi().begin('creation-key', signal)).resolves.toEqual(draft);
    expect(fetcher).toHaveBeenCalledWith('/wallpaper/wallpapers', {
      method: 'POST',
      headers: new Headers({
        'Content-Type': 'application/json',
        Authorization: 'Bearer owner-token',
        'Idempotency-Key': 'creation-key',
      }),
      body: '{}',
      signal,
    });
  }
);

it.each([
  { state: 'awaiting-source', assetId: 'asset/one' },
  {
    state: 'accepting-source',
    assetId: 'asset/one',
    candidateId: 'candidate/one',
    attentionRequired: true,
  },
  { state: 'published', assetId: 'asset/one', sourceId: 'source/one' },
  { state: 'failed' },
])('loads a Wallpaper whose durable state is $state', drivenAdapterUnitTests, async (status) => {
  const response = { ...draft, ...status };
  const fetcher = vi.fn(async () => Response.json({ ...response, internal: 'ignored' }));
  vi.stubGlobal('fetch', fetcher);
  const signal = new AbortController().signal;
  await expect(browserCreationApi().status('wallpaper/one', signal)).resolves.toEqual(response);
  expect(fetcher).toHaveBeenCalledWith('/wallpaper/wallpapers/wallpaper%2Fone', {
    headers: new Headers({ Authorization: 'Bearer owner-token' }),
    signal,
  });
});

it.each([
  { wallpaperId: undefined },
  { createdAt: null },
  { assetId: 123 },
  { sourceId: 123 },
  { state: 'unknown' },
])('rejects invalid durable Wallpaper data %j', drivenAdapterUnitTests, async (invalid) => {
  vi.stubGlobal('fetch', async () => Response.json({ ...draft, ...invalid }));
  await expect(
    browserCreationApi().status('wallpaper/one', new AbortController().signal)
  ).rejects.toThrow('Invalid Wallpaper response');
});

it.each([
  [409, 'Sources changed or their current limit was reached.'],
  [413, 'Image exceeds the current upload limit.'],
  [422, 'Asset rejected this image under its current policy.'],
])(
  'marks upload rejection %i as requiring a new intake candidate',
  drivenAdapterUnitTests,
  async (status, message) => {
    vi.stubGlobal('fetch', async () => new Response(null, { status }));
    const upload = browserCreationApi().upload(
      'asset/one',
      'candidate/one',
      new File(['image'], 'wallpaper.png'),
      new AbortController().signal
    );
    await expect(upload).rejects.toBeInstanceOf(SourceIntakeError);
    await expect(upload).rejects.toMatchObject({
      restartCandidate: true,
      message: expect.stringContaining(message),
    });
  }
);

it.each([
  [401, 'Your session expired. Sign in again.'],
  [500, 'The upload service is temporarily unavailable. Try again with the same file.'],
  [503, 'The upload service is temporarily unavailable. Try again with the same file.'],
])(
  'keeps the existing candidate after upload failure %i',
  drivenAdapterUnitTests,
  async (status, message) => {
    vi.stubGlobal('fetch', async () => new Response(null, { status }));
    const upload = browserCreationApi().upload(
      'asset/one',
      'candidate/one',
      new File(['image'], 'wallpaper.png'),
      new AbortController().signal
    );
    await expect(upload).rejects.toThrow(message);
    await expect(upload).rejects.not.toBeInstanceOf(SourceIntakeError);
    if (status === 503) await expect(upload).rejects.toBeInstanceOf(ServiceUnavailableError);
    else await expect(upload).rejects.not.toBeInstanceOf(ServiceUnavailableError);
  }
);

it.each([
  ['delay-seconds', '12', 12],
  ['future HTTP-date', 'Fri, 25 Dec 2026 12:00:10 GMT', 10],
  ['zero seconds', '0', undefined],
  ['negative seconds', '-5', undefined],
  ['past HTTP-date', 'Fri, 25 Dec 2026 11:59:50 GMT', undefined],
  ['invalid header', 'not-a-date', undefined],
  ['blank header', '   ', undefined],
])(
  'parses Retry-After header for %s',
  drivenAdapterUnitTests,
  async (_name, header, retryAfter) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-25T12:00:00.200Z'));
    try {
      vi.stubGlobal(
        'fetch',
        async () => new Response(null, { status: 429, headers: { 'Retry-After': header } })
      );
      await expect(
        browserCreationApi().begin('creation-key', new AbortController().signal)
      ).rejects.toMatchObject({ retryAfter, rateLimited: true });
    } finally {
      vi.restoreAllMocks();
    }
  }
);

it(
  'asks for sign-in before sending a protected creation or source-management request',
  drivenAdapterUnitTests,
  async () => {
    clearTokenProvider();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const signal = new AbortController().signal;
    await expect(browserCreationApi().begin('creation-key', signal)).rejects.toThrow(
      'Sign in to create a Wallpaper.'
    );
    await expect(withdrawSource('asset', 'source', '1', signal)).rejects.toThrow(
      'Sign in to manage Wallpaper Sources.'
    );
    expect(fetcher).not.toHaveBeenCalled();
  }
);

describe('creating a batch of Wallpapers', drivenAdapterUnitTests, () => {
  const policy = { policy: { admission: { maxBytes: 100, maxPixels: 100, maxAxis: 10 } } };
  const quiet = { creationKey: () => 'key', onTransfer: () => {} };
  const image = () => new File(['image'], 'wallpaper.png');

  /** Answers each request only when the test releases it. */
  function heldRequests() {
    const requests: { url: string; answer: (response: Response) => Promise<void> }[] = [];
    vi.stubGlobal(
      'fetch',
      (url: string, { signal }: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          requests.push({
            url,
            answer: async (response) => {
              resolve(response);
              await vi.waitFor(() => expect(response.bodyUsed || !response.ok).toBe(true));
            },
          });
        })
    );
    return requests;
  }
  const candidateUrl = (id: string) => `/asset/assets/asset/source-candidates/${id}/bytes`;
  const ready = (candidateId: string) => Response.json({ candidateId, status: 'ready' });

  it('shares one upload policy request that a cancelled file stops waiting for', async () => {
    const requests = heldRequests();
    const batch = browserCreationBatch();
    const cancelled = new AbortController();
    const first = Promise.allSettled([batch(quiet).policy(cancelled.signal)]);
    const second = batch(quiet).policy(new AbortController().signal);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    cancelled.abort();
    await expect(first).resolves.toMatchObject([{ reason: { name: 'AbortError' } }]);
    await requests[0].answer(Response.json(policy));
    await expect(second).resolves.toMatchObject({ maxBytes: 100 });
    await expect(batch(quiet).policy(new AbortController().signal)).resolves.toMatchObject({
      maxBytes: 100,
    });
    expect(requests).toHaveLength(1);
  });

  it('asks for the upload policy again after a failed request', async () => {
    const answers = [new Response(null, { status: 503 }), Response.json(policy)];
    vi.stubGlobal('fetch', async () => answers.shift());
    const api = browserCreationBatch()(quiet);
    const signal = new AbortController().signal;
    await expect(api.policy(signal)).rejects.toThrow('temporarily unavailable');
    await expect(api.policy(signal)).resolves.toMatchObject({ maxBytes: 100 });
  });

  it('sends one image at a time, in order, and continues after a failed or cancelled one', async () => {
    const requests = heldRequests();
    const batch = browserCreationBatch();
    const started: string[] = [];
    const send = (id: string, signal: AbortSignal) =>
      batch({ ...quiet, onTransfer: () => started.push(id) }).upload('asset', id, image(), signal);
    const signal = new AbortController().signal;
    const waiting = new AbortController();
    const first = send('first', signal);
    const second = send('second', waiting.signal);
    const third = send('third', signal);
    const settled = Promise.allSettled([first, second]);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].url).toBe(candidateUrl('first'));
    expect(started).toEqual(['first']);
    waiting.abort();
    await requests[0].answer(new Response(null, { status: 502 }));
    await expect(settled).resolves.toMatchObject([
      { reason: { message: expect.stringContaining('temporarily unavailable') } },
      { reason: { name: 'AbortError' } },
    ]);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].url).toBe(candidateUrl('third'));
    expect(started).toEqual(['first', 'third']);
    await requests[1].answer(ready('third'));
    await expect(third).resolves.toEqual({ candidateId: 'third', status: 'ready' });
  });
});
