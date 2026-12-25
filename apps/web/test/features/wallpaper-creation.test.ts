import { expect, it } from 'vitest';
import { uploadFirstSource, type CreationApi } from '@/features/wallpaper-creation';
import { capabilityTests } from '../helpers/tags';

it(
  'records the candidate intent before acceptance and waits for durable Wallpaper publication',
  capabilityTests,
  async () => {
    const calls: string[] = [];
    let polls = 0;
    const status = {
      wallpaperId: 'wallpaper-1',
      state: 'awaiting-source' as const,
      assetId: 'asset-1',
      sourceId: null,
      createdAt: '2026-10-22T00:00:00Z',
    };
    const api: CreationApi<string> = {
      candidateStatus: async () => ({ candidateId: 'candidate-1', status: 'ready' }),
      begin: async (key) => {
        calls.push(`begin:${key}`);
        return status;
      },
      status: async () => {
        calls.push('status');
        return ++polls === 1
          ? { ...status, state: 'accepting-source' }
          : { ...status, state: 'published', sourceId: 'source-1' };
      },
      policy: async () => ({ maxBytes: 100 }),
      candidate: async () => {
        calls.push('candidate');
        return { candidateId: 'candidate-1', status: 'awaiting-bytes' };
      },
      expectSource: async (_id, candidate, intent) => {
        calls.push(`intent:${candidate}:${intent}`);
      },
      upload: async () => {
        calls.push('upload');
        return { candidateId: 'candidate-1', status: 'ready' };
      },
      accept: async () => {
        calls.push('accept');
        return { candidateId: 'candidate-1', status: 'accepted' };
      },
      wait: async () => {},
    };
    const result = await uploadFirstSource(
      api,
      { value: 'image', size: 80 },
      'request-1',
      new AbortController().signal
    );
    expect(result).toMatchObject({
      kind: 'published',
      wallpaper: { wallpaperId: 'wallpaper-1', assetId: 'asset-1', sourceId: 'source-1' },
    });
    expect(calls).toEqual([
      'begin:request-1',
      'candidate',
      'intent:candidate-1:wallpaper-1',
      'upload',
      'accept',
      'status',
      'status',
    ]);
  }
);
it(
  'returns a durable pending receipt instead of claiming success during delayed confirmation',
  capabilityTests,
  async () => {
    const status = {
      wallpaperId: 'wallpaper-1',
      state: 'creating-asset' as const,
      assetId: null,
      sourceId: null,
      createdAt: '2026-10-22T00:00:00Z',
    };
    let polls = 0;
    const api: CreationApi<string> = {
      candidateStatus: async () => ({ candidateId: 'candidate-1', status: 'ready' }),
      begin: async () => status,
      status: async () => {
        polls++;
        return status;
      },
      policy: async () => ({ maxBytes: 100 }),
      candidate: async () => {
        throw new Error('No Asset');
      },
      expectSource: async () => {},
      upload: async () => {
        throw new Error('No Asset');
      },
      accept: async () => {
        throw new Error('No Asset');
      },
      wait: async () => {},
    };
    expect(
      await uploadFirstSource(
        api,
        { value: 'image', size: 80 },
        'key',
        new AbortController().signal
      )
    ).toEqual({ kind: 'pending', wallpaper: status });
    expect(polls).toBe(30);
  }
);
it(
  'resumes a retained inspecting candidate through its durable status before accepting',
  capabilityTests,
  async () => {
    const calls: string[] = [];
    let inspected = 0;
    const status = {
      wallpaperId: 'wallpaper',
      state: 'awaiting-source' as const,
      assetId: 'asset',
      sourceId: null,
      createdAt: '2026-10-22T00:00:00Z',
    };
    const api: CreationApi<string> = {
      begin: async () => status,
      status: async () => ({ ...status, state: 'published', sourceId: 'source' }),
      policy: async () => ({ maxBytes: 100 }),
      candidate: async () => ({ candidateId: 'candidate', status: 'inspecting' }),
      candidateStatus: async () => {
        calls.push('inspect');
        return { candidateId: 'candidate', status: ++inspected === 2 ? 'ready' : 'inspecting' };
      },
      expectSource: async () => {
        calls.push('intent');
      },
      upload: async () => {
        throw new Error('Existing bytes');
      },
      accept: async () => {
        calls.push('accept');
        return { candidateId: 'candidate', status: 'accepted' };
      },
      wait: async () => {},
    };
    expect(
      await uploadFirstSource(
        api,
        { value: 'image', size: 80 },
        'key',
        new AbortController().signal
      )
    ).toMatchObject({ kind: 'published' });
    expect(calls).toEqual(['inspect', 'inspect', 'intent', 'accept']);
  }
);
it(
  'sends the image again when the inspection of a retained candidate was interrupted',
  capabilityTests,
  async () => {
    const sent: string[] = [];
    const status = {
      wallpaperId: 'wallpaper',
      state: 'awaiting-source' as const,
      assetId: 'asset',
      sourceId: null,
      createdAt: '2026-10-22T00:00:00Z',
    };
    const candidate = () => ({
      candidateId: 'candidate',
      status: sent.length > 0 ? 'ready' : 'inspecting',
    });
    const api: CreationApi<string> = {
      begin: async () => status,
      status: async () => ({ ...status, state: 'published', sourceId: 'source' }),
      policy: async () => ({ maxBytes: 100 }),
      candidate: async () => candidate(),
      candidateStatus: async () => candidate(),
      expectSource: async () => {},
      upload: async (_asset, id, file) => {
        sent.push(`${id}:${file}`);
        return candidate();
      },
      accept: async () => ({ candidateId: 'candidate', status: 'accepted' }),
      wait: async () => {},
    };
    expect(
      await uploadFirstSource(
        api,
        { value: 'image', size: 80 },
        'key',
        new AbortController().signal
      )
    ).toMatchObject({ kind: 'published' });
    expect(sent).toEqual(['candidate:image']);
  }
);
it(
  'resumes the original Wallpaper after reload and uses its stable first-Source identity',
  capabilityTests,
  async () => {
    const calls: string[] = [];
    const saved = {
      wallpaperId: 'retained-wallpaper',
      state: 'awaiting-source' as const,
      assetId: 'asset-1',
      sourceId: null,
      createdAt: '2026-10-22T00:00:00Z',
    };
    const api: CreationApi<string> = {
      candidateStatus: async () => ({ candidateId: 'candidate-1', status: 'ready' }),
      begin: async () => {
        throw new Error('Must resume the original');
      },
      status: async () => {
        calls.push('status');
        return calls.length === 1 ? saved : { ...saved, state: 'published', sourceId: 'source-1' };
      },
      policy: async () => ({ maxBytes: 100 }),
      candidate: async (_asset, key) => {
        calls.push(`candidate:${key}`);
        return { candidateId: 'candidate-1', status: 'accepted' };
      },
      expectSource: async (id, candidate, intent) => {
        calls.push(`intent:${id}:${candidate}:${intent}`);
      },
      upload: async () => {
        throw new Error('Bytes already inspected');
      },
      accept: async () => {
        throw new Error('Already accepted');
      },
      wait: async () => {},
    };
    expect(
      await uploadFirstSource(
        api,
        {
          get value(): string {
            throw new Error('The saved Source does not need the reselected file');
          },
          size: 80,
        },
        { wallpaperId: saved.wallpaperId },
        new AbortController().signal
      )
    ).toMatchObject({ kind: 'published', wallpaper: { wallpaperId: saved.wallpaperId } });
    expect(calls).toEqual([
      'status',
      'candidate:retained-wallpaper-first-source',
      'intent:retained-wallpaper:candidate-1:retained-wallpaper',
      'status',
    ]);
  }
);

const awaitingWallpaper = {
  wallpaperId: 'saved-wallpaper',
  state: 'awaiting-source' as const,
  assetId: 'saved-asset',
  sourceId: null,
  createdAt: '2026-10-22T00:00:00Z',
};
const readyCandidate = { candidateId: 'ready-candidate', status: 'ready' };
const readySourceApi: Omit<CreationApi<string>, 'accept' | 'wait'> = {
  begin: async () => awaitingWallpaper,
  status: async () => {
    throw new Error('Unexpected Wallpaper publication lookup');
  },
  policy: async () => ({ maxBytes: 100 }),
  candidate: async () => readyCandidate,
  candidateStatus: async () => readyCandidate,
  expectSource: async () => {},
  upload: async () => {
    throw new Error('The existing candidate has already been inspected');
  },
};

it(
  'returns saved Wallpaper progress without waiting for publication when acceptance remains pending',
  capabilityTests,
  async () => {
    const api: CreationApi<string> = {
      ...readySourceApi,
      accept: async () => ({ ...readyCandidate, status: 'accepting' }),
      wait: async () => {
        throw new Error('Acceptance has not completed');
      },
    };
    await expect(
      uploadFirstSource(api, { value: 'image', size: 80 }, 'key', new AbortController().signal)
    ).resolves.toEqual({ kind: 'pending', wallpaper: awaitingWallpaper });
  }
);

it(
  'starts the publication wait on acceptance and lets that wait observe cancellation',
  capabilityTests,
  async () => {
    const controller = new AbortController();
    const cancellation = new Error('Editor closed');
    const waits: boolean[] = [];
    const api: CreationApi<string> = {
      ...readySourceApi,
      accept: () => {
        queueMicrotask(() => queueMicrotask(() => controller.abort(cancellation)));
        return Promise.resolve({ ...readyCandidate, status: 'accepted' });
      },
      wait: (signal) => {
        waits.push(signal.aborted);
        if (signal.aborted) return Promise.reject(signal.reason);
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Wait canceled', 'AbortError')),
            { once: true }
          );
        });
      },
    };
    await expect(
      uploadFirstSource(api, { value: 'image', size: 80 }, 'key', controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError', message: 'Wait canceled' });
    expect(waits).toEqual([false]);
  }
);

it.each([
  ['published', 'published'],
  ['accepting-source', 'Sources changed'],
] as const)(
  'reads a refused intent for an accepted Source from a Wallpaper that is %s',
  capabilityTests,
  async (state, outcome) => {
    const upload = uploadFirstSource(
      {
        ...readySourceApi,
        status: async () => ({ ...awaitingWallpaper, state }),
        candidate: async () => ({ ...readyCandidate, status: 'accepted' }),
        expectSource: async () => {
          throw new Error('Sources changed');
        },
        accept: async () => {
          throw new Error('Already accepted');
        },
        wait: async () => {},
      },
      { value: 'image', size: 80 },
      'key',
      new AbortController().signal
    );
    await expect(
      upload.then(
        ({ kind }) => kind,
        ({ message }) => message
      )
    ).resolves.toBe(outcome);
  }
);
