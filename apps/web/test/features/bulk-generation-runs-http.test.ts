import { afterEach, expect, it, vi } from 'vitest';
import { BulkGenerationError } from '@/features/bulk-generation';
import { browserBulkGenerationApi } from '@/features/bulk-generation/adapters/http';
import { drivenAdapterUnitTests } from '../helpers/tags';

const reference = {
  runId: 'run_1',
  planId: 'plan_1',
  revision: 'revision-a',
  highWaterMark: 42,
  scope: { assetTypes: ['wallpaper'] },
  state: 'running',
  createdAt: '2026-12-01T11:00:00.000Z',
};
const view = {
  ...reference,
  state: 'completed-with-failures',
  finishedAt: '2026-12-01T11:05:00.000Z',
  activeRevision: 'revision-a',
  cursor: 42,
  progress: { assets: 3, dispatched: 2, skipped: 1, running: 0, completed: 1, failed: 1 },
  running: [],
  failures: [
    {
      assetId: 'asset_b',
      failedAt: '2026-12-01T11:04:00.000Z',
      failure: { kind: 'targets', targets: [{ target: '{"width":1920}', reason: 'processing' }] },
    },
    { assetId: 'asset_c', failedAt: '2026-12-01T11:04:30.000Z', failure: { kind: 'exhausted' } },
  ],
  recovery: 'new-scoped-plan',
};
const problem = (name: string, status: number) =>
  Response.json(
    { type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`, status },
    { status }
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

it('starts a plan with the caller idempotency key', drivenAdapterUnitTests, async () => {
  const fetcher = vi.fn(async () => Response.json(reference, { status: 201 }));
  vi.stubGlobal('fetch', fetcher);
  await expect(browserBulkGenerationApi().startPlan('plan/1', 'key-1')).resolves.toEqual(reference);
  expect(fetcher).toHaveBeenCalledWith('/asset/bulk-generation/plans/plan%2F1/start', {
    method: 'POST',
    headers: new Headers({ 'Idempotency-Key': 'key-1' }),
  });
});

it.each([
  ['pauseRun', 'pause'],
  ['resumeRun', 'resume'],
] as const)('%s with the caller idempotency key', drivenAdapterUnitTests, async (method, path) => {
  const fetcher = vi.fn(async () => Response.json({ ...reference, state: 'pausing' }));
  vi.stubGlobal('fetch', fetcher);
  await expect(browserBulkGenerationApi()[method]('run/1', 'key-1')).resolves.toEqual({
    ...reference,
    state: 'pausing',
  });
  expect(fetcher).toHaveBeenCalledWith(`/asset/bulk-generation/runs/run%2F1/${path}`, {
    method: 'POST',
    headers: new Headers({ 'Idempotency-Key': 'key-1' }),
  });
});

it.each([
  ['needs-replan', 'Plan and start its Assets again'],
  ['run-finished', 'already finished'],
])('explains a %s control rejection', drivenAdapterUnitTests, async (name, message) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => problem(name, 409))
  );
  await expect(browserBulkGenerationApi().resumeRun('run_1', 'key')).rejects.toThrow(message);
});

it.each(['pausing', 'paused', 'needs-replan'])(
  'reads a %s run',
  drivenAdapterUnitTests,
  async (state) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ...view, state }))
    );
    await expect(browserBulkGenerationApi().run('run_1')).resolves.toMatchObject({ state });
  }
);

it('reads a run with its failures and recovery', drivenAdapterUnitTests, async () => {
  const fetcher = vi.fn(async () => Response.json(view));
  vi.stubGlobal('fetch', fetcher);
  await expect(browserBulkGenerationApi().run('run/1')).resolves.toEqual(view);
  expect(fetcher).toHaveBeenCalledWith('/asset/bulk-generation/runs/run%2F1', {
    signal: undefined,
  });
});

it.each([
  ['overlapping-run', 409, 'already covers'],
  ['plan-not-ready', 409, 'still planning'],
])('explains a %s start rejection', drivenAdapterUnitTests, async (name, status, message) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => problem(name, status))
  );
  const started = browserBulkGenerationApi().startPlan('plan_1', 'key');
  await expect(started).rejects.toBeInstanceOf(BulkGenerationError);
  await expect(started).rejects.toThrow(message);
});

it('reports an unknown run', drivenAdapterUnitTests, async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => problem('run-not-found', 404))
  );
  await expect(browserBulkGenerationApi().run('run_missing')).rejects.toThrow(
    'This run does not exist.'
  );
});

it.each([
  ['an unknown state', { ...view, state: 'exploded' }],
  ['an unknown failure', { ...view, failures: [{ ...view.failures[1], failure: { kind: 'x' } }] }],
  ['an unknown recovery', { ...view, recovery: 'retry-now' }],
  ['a fractional total', { ...view, progress: { ...view.progress, running: 0.5 } }],
])('rejects a run with %s', drivenAdapterUnitTests, async (_name, body) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body))
  );
  await expect(browserBulkGenerationApi().run('run_1')).rejects.toThrow('Invalid');
});
