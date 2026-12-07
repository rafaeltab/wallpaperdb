import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SourceIntakeError } from '@/features/wallpaper-creation';
import { browserCreationApi, withdrawSource } from '@/features/wallpaper-creation/adapters/http';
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
