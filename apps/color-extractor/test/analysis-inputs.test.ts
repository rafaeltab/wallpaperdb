import { Effect } from 'effect';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { assetAnalysisInputsLayer } from '../src/adapters/analysis-inputs/index.js';
import { AnalysisInputs } from '../src/capabilities/analysis/index.js';
import { assetToken, controlledAsset } from './fixtures/controlled-asset.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let asset: Awaited<ReturnType<typeof controlledAsset>>;
beforeAll(async () => {
  asset = await controlledAsset();
});
afterAll(() => asset.close());

function client(id: string, token = assetToken) {
  const request = {
    analysisInputId: id,
    assetId: 'asset_1',
    sourceId: 'source_1',
    occurrence: { source: 'https://wallpaperdb/asset', id },
    timestamp: '2026-12-24T10:00:00.000Z',
  };
  const run = <A, E>(use: (inputs: AnalysisInputs) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      AnalysisInputs.use(use).pipe(
        Effect.provide(assetAnalysisInputsLayer({ origin: asset.origin, token }))
      )
    );
  return {
    read: () => run((inputs) => inputs.read(request)),
    state: () => run((inputs) => inputs.state(request)),
  };
}
interface Change {
  status?: number;
  headers?: Record<string, string>;
}
const offer = (id: string, change: Change = {}) =>
  asset.inputs.set(id, {
    assetId: 'asset_1',
    sourceId: 'source_1',
    bytes: Buffer.from('first default'),
    ...change,
  });

it('reads and checks the bound Source', drivenAdapterIntegrationTests, async () => {
  offer('analysis/first');
  const input = client('analysis/first');
  expect(await input.read()).toEqual({ state: 'available', bytes: Buffer.from('first default') });
  expect(await input.state()).toBe('available');
  expect(asset.requests.slice(-2).map((request) => request.method)).toEqual(['GET', 'HEAD']);
});

it.each([
  { status: 410, state: 'unavailable' },
  { status: 403, state: 'deleted' },
])('reads $status as $state', drivenAdapterIntegrationTests, async ({ status, state }) => {
  offer('analysis-ended', { status });
  const input = client('analysis-ended');
  expect(await input.read()).toEqual({ state });
  expect(await input.state()).toBe(state);
});

it.each<{ name: string; change: Change }>([
  { name: 'an unknown input', change: { status: 404 } },
  { name: 'a server failure', change: { status: 503 } },
  { name: 'another Source', change: { headers: { 'x-source-id': 'source_later' } } },
  { name: 'another Asset', change: { headers: { 'x-asset-id': 'asset_other' } } },
])('fails for another attempt on $name', drivenAdapterIntegrationTests, async ({ change }) => {
  offer('analysis-failing', change);
  const input = client('analysis-failing');
  await expect(input.read()).rejects.toMatchObject({ operation: 'read-analysis-input' });
  await expect(input.state()).rejects.toMatchObject({ operation: 'check-analysis-input' });
});

it('rejects bytes that differ from their digest', drivenAdapterIntegrationTests, async () => {
  offer('analysis-corrupt', { headers: { 'x-content-sha256': '0'.repeat(64) } });
  await expect(client('analysis-corrupt').read()).rejects.toMatchObject({
    cause: { message: expect.stringContaining('digest') },
  });
});

it(
  'fails for another attempt when its credential is refused',
  drivenAdapterIntegrationTests,
  async () => {
    offer('analysis-refused');
    await expect(client('analysis-refused', 'wrong').read()).rejects.toMatchObject({
      _tag: 'ExtractionUnavailable',
    });
  }
);
