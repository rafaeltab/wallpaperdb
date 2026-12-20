import { afterEach, expect, it, vi } from 'vitest';
import { BulkGenerationError } from '@/features/bulk-generation';
import { browserBulkGenerationApi } from '@/features/bulk-generation/adapters/http';
import { drivenAdapterUnitTests } from '../helpers/tags';

const reference = {
  planId: 'plan_1',
  revision: 'revision-a',
  highWaterMark: 42,
  scope: { assetTypes: ['wallpaper'] },
  createdAt: '2026-12-01T10:00:00.000Z',
};
const target = {
  assetType: 'wallpaper',
  target: '{"width":1920}',
  configured: true,
  applicable: 3,
  new: 2,
  unchanged: 1,
  retired: 0,
};
const problem = (name: string, status: number) =>
  Response.json(
    { type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`, status },
    { status }
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

it(
  'creates a plan with the caller idempotency key and no credentials',
  drivenAdapterUnitTests,
  async () => {
    const fetcher = vi.fn(async () => Response.json(reference, { status: 201 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(
      browserBulkGenerationApi().createPlan({ assetTypes: ['wallpaper'] }, 'key-1')
    ).resolves.toEqual(reference);
    expect(fetcher).toHaveBeenCalledWith('/asset/bulk-generation/plans', {
      method: 'POST',
      headers: new Headers({ 'Content-Type': 'application/json', 'Idempotency-Key': 'key-1' }),
      body: '{"assetTypes":["wallpaper"]}',
    });
  }
);

it('reads a plan page after a cursor', drivenAdapterUnitTests, async () => {
  const view = {
    ...reference,
    scope: { assetIds: ['asset_a'] },
    state: 'planned',
    readiness: 'ready',
    activeRevision: 'revision-a',
    assets: 3,
    plannedAt: '2026-12-01T10:00:05.000Z',
    targets: [target],
    nextCursor: 'cursor-2',
  };
  const fetcher = vi.fn(async () => Response.json(view));
  vi.stubGlobal('fetch', fetcher);
  await expect(browserBulkGenerationApi().plan('plan/1', 'cursor+1')).resolves.toEqual(view);
  expect(fetcher).toHaveBeenCalledWith('/asset/bulk-generation/plans/plan%2F1?after=cursor%2B1', {
    signal: undefined,
  });
});

it('reads the active configuration', drivenAdapterUnitTests, async () => {
  const configuration = {
    revision: 'revision-a',
    assetTypes: [{ assetType: 'picture', targets: 28 }],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(configuration))
  );
  await expect(browserBulkGenerationApi().configuration()).resolves.toEqual(configuration);
});

it.each([
  ['idempotency-conflict', 409, 'already used'],
  ['configuration-changed', 409, 'configuration changed'],
  ['unknown-asset-type', 422, 'not configured'],
  ['invalid-request', 400, 'not accepted'],
])('explains a %s rejection', drivenAdapterUnitTests, async (name, status, message) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => problem(name, status))
  );
  const created = browserBulkGenerationApi().createPlan({ assetIds: ['asset_a'] }, 'key');
  await expect(created).rejects.toBeInstanceOf(BulkGenerationError);
  await expect(created).rejects.toThrow(message);
});

it('reports an unknown plan', drivenAdapterUnitTests, async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => problem('plan-not-found', 404))
  );
  await expect(browserBulkGenerationApi().plan('plan_missing')).rejects.toThrow(
    'This plan does not exist.'
  );
});

it(
  'does not show an unexplained failure as an operator message',
  drivenAdapterUnitTests,
  async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('secret detail', { status: 500 }))
    );
    const read = browserBulkGenerationApi().configuration();
    await expect(read).rejects.not.toBeInstanceOf(BulkGenerationError);
    await expect(read).rejects.toThrow('status 500');
  }
);

it.each([
  ['a plan without readiness', { ...reference, state: 'planned', targets: [] }],
  [
    'a summary with a fractional count',
    {
      ...reference,
      state: 'planned',
      readiness: 'ready',
      activeRevision: null,
      assets: 1,
      targets: [{ ...target, new: 1.5 }],
    },
  ],
])('rejects %s', drivenAdapterUnitTests, async (_name, body) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body))
  );
  await expect(browserBulkGenerationApi().plan('plan_1')).rejects.toThrow('Invalid');
});
