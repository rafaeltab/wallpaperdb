import { afterEach, expect, it, vi } from 'vitest';
import { drivenAdapterUnitTests } from '../helpers/tags';
vi.mock('@/lib/auth/token-provider', () => ({ getAuthToken: async () => 'owner-token' }));
afterEach(() => vi.unstubAllGlobals());
it(
  'sends the captured current revision and independent correlation for an additional Source',
  drivenAdapterUnitTests,
  async () => {
    const { browserSourceBatchApi } = await import('@/features/wallpaper-creation/adapters/http');
    const requests: { url: string; options: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: RequestInit) => {
        requests.push({ url, options });
        return new Response(
          JSON.stringify({
            operation: 'add',
            candidateId: 'candidate-2',
            status: 'accepted',
            expectedSourceSetRevision: '1',
            sourceId: 'source-2',
          }),
          { headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    expect(
      await browserSourceBatchApi().accept(
        'asset',
        'candidate-2',
        '1',
        'independent',
        new AbortController().signal
      )
    ).toMatchObject({ status: 'accepted', sourceId: 'source-2' });
    expect(requests[0]?.url).toBe('/asset/assets/asset/source-candidates/candidate-2/accept');
    expect(JSON.parse(String(requests[0]?.options.body))).toEqual({
      operation: 'add',
      expectedSourceSetRevision: '1',
    });
    expect(new Headers(requests[0]?.options.headers).get('X-Correlation-Id')).toBe('independent');
  }
);
it(
  'keeps candidate continuation opaque and preserves pending work outside the returned page',
  drivenAdapterUnitTests,
  async () => {
    const { ownedSources } = await import('@/features/wallpaper-creation/adapters/http');
    const requests: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requests.push(url);
        return new Response(
          JSON.stringify({
            sourceSetRevision: '1',
            defaultSourceId: null,
            sources: [],
            candidates: [],
            hasPendingCandidates: true,
            nextCandidateCursor: '12:candidate-before',
          }),
          { headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    expect(
      await ownedSources('asset', new AbortController().signal, '44:candidate-after')
    ).toMatchObject({
      hasPendingCandidates: true,
      nextCandidateCursor: '12:candidate-before',
      candidates: [],
    });
    expect(requests).toEqual(['/asset/assets/asset/sources?candidateCursor=44%3Acandidate-after']);
  }
);

it(
  'projects committed Source dimensions while preserving the default and revision',
  drivenAdapterUnitTests,
  async () => {
    const { ownedSources } = await import('@/features/wallpaper-creation/adapters/http');
    const facts = { width: 1800, height: 900 };
    const response = {
      sourceSetRevision: '9007199254740993',
      defaultSourceId: 'source-committed',
      sources: [{ sourceId: 'source-committed', facts }],
      candidates: [],
      hasPendingCandidates: false,
    };
    const fetchSources = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          ...response,
          sources: [{ sourceId: 'source-committed', facts: { ...facts, mimeType: 'image/webp' } }],
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          ...response,
          sources: [{ sourceId: 'source-committed', facts: { ...facts, width: '1800' } }],
        })
      );
    vi.stubGlobal('fetch', fetchSources);
    const signal = new AbortController().signal;
    await expect(ownedSources('asset', signal)).resolves.toEqual(response);
    await expect(ownedSources('asset', signal)).rejects.toThrow('Invalid accepted Source response');
  }
);

it(
  'translates immutable replacement intent on create, accept and saved candidate discovery',
  drivenAdapterUnitTests,
  async () => {
    const { browserSourceBatchApi, ownedSources } = await import(
      '@/features/wallpaper-creation/adapters/http'
    );
    const requests: { url: string; options: RequestInit }[] = [];
    const mutation = { operation: 'replace-one' as const, targetSourceId: 'source/old' };
    const candidate = {
      ...mutation,
      candidateId: 'candidate-replace',
      status: 'ready',
      expectedSourceSetRevision: '9007199254740993',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: RequestInit) => {
        requests.push({ url, options });
        return new Response(
          JSON.stringify(
            url.endsWith('/sources')
              ? {
                  sourceSetRevision: '9007199254740993',
                  defaultSourceId: null,
                  sources: [],
                  hasPendingCandidates: true,
                  candidates: [candidate],
                }
              : candidate
          ),
          { headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    const api = browserSourceBatchApi(),
      signal = new AbortController().signal;
    expect(
      await api.create('stable-asset', 'replace-key', '9007199254740993', signal, mutation)
    ).toMatchObject(candidate);
    expect(
      await api.accept(
        'stable-asset',
        'candidate-replace',
        '9007199254740993',
        'replace-correlation',
        signal,
        mutation
      )
    ).toMatchObject(candidate);
    expect((await ownedSources('stable-asset', signal)).candidates).toEqual([candidate]);
    for (const request of requests.slice(0, 2))
      expect(JSON.parse(String(request.options.body))).toEqual({
        ...mutation,
        expectedSourceSetRevision: '9007199254740993',
      });
    expect(new Headers(requests[0]?.options.headers).get('Idempotency-Key')).toBe('replace-key');
  }
);

it(
  'rejects a stored replace-one candidate without its replacement target',
  drivenAdapterUnitTests,
  async () => {
    const { ownedSources } = await import('@/features/wallpaper-creation/adapters/http');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          sourceSetRevision: '1',
          defaultSourceId: null,
          hasPendingCandidates: true,
          sources: [],
          candidates: [
            {
              candidateId: 'missing-target',
              expectedSourceSetRevision: '1',
              status: 'ready',
              operation: 'replace-one',
            },
          ],
        })
      )
    );
    await expect(ownedSources('asset', new AbortController().signal)).rejects.toThrow(
      'Invalid Source candidate response'
    );
  }
);

it(
  'downloads the selected Source original using the server filename',
  drivenAdapterUnitTests,
  async () => {
    const { downloadSourceOriginal } = await import('@/features/wallpaper-creation/adapters/http');
    const fetchOriginal = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { 'Content-Disposition': 'attachment; filename="replacement-default.jpg"' },
        })
    );
    vi.stubGlobal('fetch', fetchOriginal);
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: () => 'blob:current-original',
        revokeObjectURL: () => {},
      })
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      expect(this.download).toBe('replacement-default.jpg');
    });
    const signal = new AbortController().signal;
    try {
      await downloadSourceOriginal('stable', 'replacement-default', signal);
      expect(fetchOriginal).toHaveBeenCalledWith(
        '/asset/assets/stable/sources/replacement-default/original',
        expect.objectContaining({ signal })
      );
      expect(click).toHaveBeenCalledOnce();
    } finally {
      click.mockRestore();
    }
  }
);
