import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import { AnalysisInputs } from '../src/capabilities/analysis-inputs/index.js';
import { SourceFailure } from '../src/capabilities/sources/index.js';
import { analysisHttp, analysisToken } from './fixtures/analysis-http.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const input = {
  analysisInputId: 'analysis_1',
  assetId: 'asset_1',
  sourceId: 'source_1',
  facts: { mimeType: 'image/png', byteLength: 5, digest: 'a'.repeat(64) },
};
const url = '/internal/analysis-inputs/analysis_1';
const headers = { authorization: `Bearer ${analysisToken}` };
function inputs(closed: () => void = () => {}, seen: unknown[] = []) {
  return Layer.succeed(AnalysisInputs, {
    inspect: (purpose, id) =>
      Effect.sync(() => {
        seen.push([purpose, id]);
        return { kind: 'available', input };
      }),
    open: (purpose, id) =>
      Effect.sync(() => {
        seen.push([purpose, id]);
        return {
          kind: 'opened',
          input,
          bytes: (async function* () {
            yield new TextEncoder().encode('first');
          })(),
          close: () => Effect.sync(closed),
        };
      }),
  });
}

it(
  'serves the exact bytes and safe facts for the credential’s one purpose',
  drivingAdapterUnitTests,
  async () => {
    let closed = 0;
    const seen: unknown[] = [];
    const app = await analysisHttp(
      inputs(() => {
        closed++;
      }, seen)
    );
    try {
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('first');
      expect(response.headers).toMatchObject({
        'content-type': 'image/png',
        'content-length': '5',
        'cache-control': 'no-store',
        'x-asset-id': 'asset_1',
        'x-source-id': 'source_1',
        'x-content-sha256': 'a'.repeat(64),
      });
      expect(seen).toEqual([['wallpaper-colors', 'analysis_1']]);
      await expect.poll(() => closed).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  }
);

it('answers an availability check without opening the bytes', drivingAdapterUnitTests, async () => {
  const app = await analysisHttp(
    Layer.succeed(AnalysisInputs, {
      inspect: () => Effect.succeed({ kind: 'available', input }),
      open: () => Effect.die('A check must not open bytes'),
    })
  );
  try {
    const response = await app.inject({ method: 'HEAD', url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('');
    expect(response.headers['x-source-id']).toBe('source_1');
  } finally {
    await app.close();
  }
});

it.each([
  { name: 'no credential', authorization: undefined, token: analysisToken },
  { name: 'another credential', authorization: 'Bearer wrong', token: analysisToken },
  { name: 'an unconfigured credential', authorization: 'Bearer ', token: '' },
])('refuses $name before looking up the input', drivingAdapterUnitTests, async (c) => {
  const seen: unknown[] = [];
  const app = await analysisHttp(inputs(undefined, seen), c.token);
  try {
    for (const method of ['GET', 'HEAD'] as const) {
      const response = await app.inject({
        method,
        url,
        headers: c.authorization ? { authorization: c.authorization } : {},
      });
      expect(response.statusCode).toBe(401);
    }
    expect(seen).toEqual([]);
  } finally {
    await app.close();
  }
});

it.each([
  { kind: 'unknown', status: 404, type: 'not-found' },
  { kind: 'deleted', status: 403, type: 'asset-deleted' },
  { kind: 'unavailable', status: 410, type: 'analysis-input-unavailable' },
] as const)('answers $status for an $kind input', drivingAdapterUnitTests, async (c) => {
  const app = await analysisHttp(
    Layer.succeed(AnalysisInputs, {
      inspect: () => Effect.succeed({ kind: c.kind }),
      open: () => Effect.succeed({ kind: c.kind }),
    })
  );
  try {
    const response = await app.inject({ url, headers });
    expect(response.statusCode).toBe(c.status);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json().type).toMatch(new RegExp(`/${c.type}\\.md$`));
    expect((await app.inject({ method: 'HEAD', url, headers })).statusCode).toBe(c.status);
  } finally {
    await app.close();
  }
});

it('answers a storage or capacity failure as retryable', drivingAdapterUnitTests, async () => {
  const failure = new SourceFailure({ operation: 'read', cause: 'private-bucket' });
  const app = await analysisHttp(
    Layer.succeed(AnalysisInputs, {
      inspect: () => Effect.fail(failure),
      open: () => Effect.fail(failure),
    })
  );
  try {
    const response = await app.inject({ url, headers });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private-bucket');
  } finally {
    await app.close();
  }
});
