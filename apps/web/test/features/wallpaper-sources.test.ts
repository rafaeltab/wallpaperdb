import { expect, it } from 'vitest';
import {
  createWallpaperSourceBatch,
  SourceIntakeError,
  type SourceBatchApi,
} from '@/features/wallpaper-creation';
import { capabilityTests } from '../helpers/tags';

it(
  'keeps the saved Wallpaper and retries only selected files after an Asset lookup fails',
  capabilityTests,
  async () => {
    const wallpaper = {
      wallpaperId: 'saved-wallpaper',
      assetId: 'saved-asset',
      sourceId: 'existing-source',
      state: 'published' as const,
      createdAt: 'now',
    };
    const creationKeys: string[] = [];
    const uploaded: Array<{ asset: string; file: string }> = [];
    const created: string[] = [];
    const sources = [{ sourceId: 'existing-source' }];
    let nextId = 0;
    let lookupFailed = false;
    const api: SourceBatchApi<string> = {
      identifier: () => String(++nextId),
      begin: async (key) => {
        creationKeys.push(key);
        if (creationKeys.length === 1)
          return { ...wallpaper, assetId: null, sourceId: null, state: 'creating-asset' };
        return wallpaper;
      },
      wallpaper: async (id) => {
        expect(id).toBe(wallpaper.wallpaperId);
        if (lookupFailed) return wallpaper;
        lookupFailed = true;
        throw new Error('Asset lookup unavailable');
      },
      list: async () => ({
        sourceSetRevision: String(sources.length),
        hasPendingCandidates: false,
        sources,
        candidates: [],
      }),
      create: async (_asset, key, revision) => {
        created.push(key);
        return { candidateId: key, expectedSourceSetRevision: revision, status: 'awaiting-bytes' };
      },
      status: async () => {
        throw new Error('Unexpected candidate status lookup');
      },
      upload: async (asset, id, file) => {
        uploaded.push({ asset, file });
        return {
          candidateId: id,
          expectedSourceSetRevision: String(sources.length),
          status: 'ready',
        };
      },
      accept: async (_asset, id, revision) => {
        const source = { sourceId: `source-${id}` };
        sources.push(source);
        return {
          ...source,
          candidateId: id,
          expectedSourceSetRevision: revision,
          status: 'accepted',
        };
      },
      expectSource: async () => {},
      cancel: async () => {},
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { creationKey: 'saved-creation' });
    batch.addFiles([
      { value: 'first', name: 'first.png' },
      { value: 'second', name: 'second.png' },
    ]);
    const [first, second] = batch.getSnapshot().rows;
    if (!first || !second) throw new Error('Expected two Source rows');
    const signal = new AbortController().signal;
    await batch.run(signal);

    expect(batch.getSnapshot()).toMatchObject({
      wallpaperId: 'saved-wallpaper',
      busy: false,
      rows: [
        { id: first.id, status: 'failed', message: 'Asset lookup unavailable' },
        { id: second.id, status: 'failed', message: 'Asset lookup unavailable' },
      ],
    });
    expect(created).toEqual([]);
    expect(uploaded).toEqual([]);
    batch.retry(first.id);
    await batch.run(signal);
    expect(batch.getSnapshot().rows).toMatchObject([
      { id: first.id, status: 'accepted' },
      { id: second.id, status: 'failed', message: 'Asset lookup unavailable' },
    ]);

    batch.retry(second.id);
    await batch.run(signal);
    expect(batch.getSnapshot().rows).toMatchObject([
      { id: first.id, status: 'accepted', sourceId: `source-${created[0]}` },
      { id: second.id, status: 'accepted', sourceId: `source-${created[1]}` },
    ]);
    expect(new Set(created).size).toBe(2);
    expect([...new Set(creationKeys)]).toEqual(['saved-creation']);
    expect(uploaded).toEqual([
      { asset: 'saved-asset', file: 'first' },
      { asset: 'saved-asset', file: 'second' },
    ]);
  }
);

it(
  'keeps later files pending when the failed initial candidate could not be cancelled',
  capabilityTests,
  async () => {
    const wallpaper = {
      wallpaperId: 'wallpaper',
      assetId: 'asset',
      sourceId: null,
      state: 'awaiting-source' as const,
      createdAt: 'now',
    };
    const candidate = {
      candidateId: 'initial-candidate',
      status: 'awaiting-bytes',
      expectedSourceSetRevision: '0',
    };
    const uploaded: string[] = [];
    const cancelled: string[] = [];
    let nextId = 0;
    const api: SourceBatchApi<string> = {
      identifier: () => String(++nextId),
      begin: async () => wallpaper,
      wallpaper: async () => wallpaper,
      list: async () => ({
        sourceSetRevision: '0',
        hasPendingCandidates: false,
        sources: [],
        candidates: [],
      }),
      create: async () => candidate,
      status: async () => candidate,
      upload: async (_asset, _candidate, file) => {
        uploaded.push(file);
        throw new SourceIntakeError('Retry this file.', true);
      },
      expectSource: async () => {},
      accept: async () => {
        throw new Error('Rejected bytes cannot be accepted');
      },
      cancel: async (_asset, id) => {
        cancelled.push(id);
        throw new Error('Cancellation response lost');
      },
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { creationKey: 'one-request' });
    batch.addFiles([
      { value: 'first', name: 'first.png' },
      { value: 'second', name: 'second.png' },
    ]);
    const signal = new AbortController().signal;
    await batch.run(signal);
    await batch.run(signal);

    expect(batch.getSnapshot()).toMatchObject({
      busy: false,
      canResume: false,
      rows: [
        { status: 'failed', message: 'Retry this file.', receipt: { candidate } },
        { status: 'pending' },
      ],
    });
    expect(uploaded).toEqual(['first']);
    expect(cancelled).toEqual(['initial-candidate']);
  }
);

it(
  'keeps one initial Wallpaper through independent rejection and retry without uploading successful Sources again',
  capabilityTests,
  async () => {
    let revision = 0;
    const uploads: string[] = [],
      intents: string[] = [];
    const candidates = new Map<
      string,
      { candidateId: string; status: string; expectedSourceSetRevision: string; sourceId?: string }
    >();
    const wallpaper = {
      wallpaperId: 'wallpaper',
      assetId: 'asset',
      sourceId: null,
      state: 'awaiting-source' as const,
      createdAt: 'now',
    };
    let published = false,
      badAttempts = 0;
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => wallpaper,
      wallpaper: async () =>
        published ? { ...wallpaper, state: 'published', sourceId: 'source-good' } : wallpaper,
      list: async () => ({
        sourceSetRevision: String(revision),
        sources: revision ? [{ sourceId: 'source-good' }] : [],
        hasPendingCandidates: false,
        candidates: [],
      }),
      create: async (_asset, key, expected) => {
        const candidate = {
          candidateId: key,
          status: 'awaiting-bytes',
          expectedSourceSetRevision: expected,
        };
        candidates.set(key, candidate);
        return candidate;
      },
      status: async (_asset, id) => {
        const candidate = candidates.get(id);
        if (!candidate) throw new Error('Unknown candidate');
        return candidate;
      },
      upload: async (_asset, id, file) => {
        uploads.push(file);
        const candidate = {
          candidateId: id,
          expectedSourceSetRevision: String(revision),
          status: file === 'bad' && ++badAttempts === 1 ? 'rejected' : 'ready',
        };
        candidates.set(id, candidate);
        return candidate;
      },
      expectSource: async (_wallpaper, id) => {
        intents.push(id);
      },
      accept: async (_asset, id, expectedRevision) => {
        expect(expectedRevision).toBe(String(revision));
        revision++;
        published = true;
        const candidate = {
          candidateId: id,
          expectedSourceSetRevision: expectedRevision,
          status: 'accepted',
          sourceId: `source-${id}`,
        };
        candidates.set(id, candidate);
        return candidate;
      },
      cancel: async () => {},
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { creationKey: 'one-request' });
    batch.addFiles([
      { value: 'bad', name: 'bad.png' },
      { value: 'good', name: 'good.png' },
    ]);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot()).toMatchObject({
      wallpaperId: 'wallpaper',
      rows: [{ status: 'failed' }, { status: 'accepted' }],
    });
    const bad = batch.getSnapshot().rows[0];
    if (!bad) throw new Error('Missing failed row');
    batch.retry(bad.id);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().rows.map((row) => row.status)).toEqual(['accepted', 'accepted']);
    expect(uploads).toEqual(['bad', 'good', 'bad']);
    expect(intents).toHaveLength(1);
  }
);

it(
  'pauses an ambiguous first acceptance and resolves it by status before admitting another initial file',
  capabilityTests,
  async () => {
    const uploads: string[] = [],
      intents: string[] = [];
    const candidates = new Map<
      string,
      { candidateId: string; status: string; expectedSourceSetRevision: string; sourceId?: string }
    >();
    let revision = 0,
      loseReply = true;
    const wallpaper = {
      wallpaperId: 'retained',
      assetId: 'asset',
      sourceId: null,
      state: 'awaiting-source' as const,
      createdAt: 'now',
    };
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => wallpaper,
      wallpaper: async () =>
        revision ? { ...wallpaper, state: 'published', sourceId: 'first' } : wallpaper,
      list: async () => ({
        sourceSetRevision: String(revision),
        sources: revision ? [{ sourceId: 'first' }] : [],
        hasPendingCandidates: false,
        candidates: [],
      }),
      create: async (_asset, key, expected) => {
        const candidate = {
          candidateId: key,
          status: 'awaiting-bytes',
          expectedSourceSetRevision: expected,
        };
        candidates.set(key, candidate);
        return candidate;
      },
      status: async (_asset, id) => {
        const candidate = candidates.get(id);
        if (!candidate) throw new Error('Missing candidate');
        return candidate;
      },
      upload: async (_asset, id, file) => {
        uploads.push(file);
        const candidate = {
          candidateId: id,
          status: 'ready',
          expectedSourceSetRevision: String(revision),
        };
        candidates.set(id, candidate);
        return candidate;
      },
      expectSource: async (_wallpaper, id) => {
        intents.push(id);
      },
      accept: async (_asset, id, expected) => {
        revision++;
        const candidate = {
          candidateId: id,
          status: 'accepted',
          expectedSourceSetRevision: expected,
          sourceId: `source-${id}`,
        };
        candidates.set(id, candidate);
        if (loseReply) {
          loseReply = false;
          throw new Error('Acceptance response lost');
        }
        return candidate;
      },
      cancel: async () => {
        throw new Error('Do not cancel ambiguous accepted work');
      },
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { creationKey: 'retained-key' });
    batch.addFiles([
      { value: 'first', name: 'first.png' },
      { value: 'second', name: 'second.png' },
    ]);
    const pending = batch.run(new AbortController().signal);
    expect(batch.run(new AbortController().signal)).toBe(pending);
    await pending;
    expect(uploads).toEqual(['first']);
    expect(
      batch.addFiles(
        Array.from({ length: 15 }, (_, index) => ({
          value: `extra-${index}`,
          name: `extra-${index}.png`,
        }))
      )
    ).toBe(false);
    await batch.run(new AbortController().signal); // Adding another action cannot silently supersede the unknown initial intent.
    expect(uploads).toEqual(['first']);
    const first = batch.getSnapshot().rows[0];
    if (!first) throw new Error('Missing first');
    batch.retry(first.id);
    await batch.run(new AbortController().signal);
    expect(uploads).toEqual(['first', 'second']);
    expect(intents).toHaveLength(1);
    expect(batch.getSnapshot().rows.map((row) => row.status)).toEqual(['accepted', 'accepted']);
    batch.retry(first.id);
    await batch.run(new AbortController().signal);
    expect(uploads).toEqual(['first', 'second']);
  }
);
it(
  'resumes a saved inspecting first candidate after reload without replacing it or uploading another file first',
  capabilityTests,
  async () => {
    const retained = {
      candidateId: 'retained-candidate',
      status: 'inspecting',
      expectedSourceSetRevision: '0',
    };
    const wallpaper = {
      wallpaperId: 'saved-wallpaper',
      assetId: 'asset',
      sourceId: null,
      state: 'awaiting-source' as const,
      createdAt: 'now',
    };
    let accepted = false;
    const intents: string[] = [];
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => {
        throw new Error('Reuse the saved Wallpaper');
      },
      wallpaper: async () =>
        accepted ? { ...wallpaper, state: 'published', sourceId: 'retained-source' } : wallpaper,
      list: async () => ({
        sourceSetRevision: '0',
        sources: [],
        hasPendingCandidates: true,
        candidates: [retained],
      }),
      create: async () => {
        throw new Error('Do not replace the pending candidate');
      },
      status: async () => ({ ...retained, status: 'ready' }),
      upload: async () => {
        throw new Error('Do not upload existing bytes');
      },
      expectSource: async (_wallpaper, candidate) => {
        intents.push(candidate);
      },
      accept: async () => {
        accepted = true;
        return { ...retained, status: 'accepted', sourceId: 'retained-source' };
      },
      cancel: async () => {
        throw new Error('Do not cancel retained work');
      },
      wait: async () => {},
    };
    const blocked = createWallpaperSourceBatch(api, { wallpaperId: 'saved-wallpaper' });
    blocked.addFiles([{ value: 'another', name: 'another.png' }]);
    await blocked.run(new AbortController().signal);
    expect(blocked.getSnapshot().rows[0]).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('initial Source is still pending'),
    });
    expect(intents).toEqual([]);
    const resumed = createWallpaperSourceBatch(api, { wallpaperId: 'saved-wallpaper' });
    resumed.resume({ value: 'same-image', name: 'same.png' }, retained);
    await resumed.run(new AbortController().signal);
    expect(resumed.getSnapshot()).toMatchObject({
      wallpaperId: 'saved-wallpaper',
      assetId: 'asset',
      rows: [{ status: 'accepted', sourceId: 'retained-source' }],
    });
    expect(intents).toEqual(['retained-candidate']);
  }
);
it(
  'retries a stale additional candidate against current membership and never repeats a successful file',
  capabilityTests,
  async () => {
    const { SourceIntakeError } = await import('@/features/wallpaper-creation');
    const uploads: string[] = [],
      cancellations: string[] = [];
    let revision = 1,
      conflict = true;
    const wallpaper = {
      wallpaperId: 'published',
      assetId: 'asset',
      sourceId: 'first',
      state: 'published' as const,
      createdAt: 'now',
    };
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => wallpaper,
      wallpaper: async () => wallpaper,
      list: async () => ({
        sourceSetRevision: String(revision),
        sources: [{ sourceId: 'first' }],
        hasPendingCandidates: false,
        candidates: [],
      }),
      create: async (_asset, key, expected) => ({
        candidateId: key,
        status: 'awaiting-bytes',
        expectedSourceSetRevision: expected,
      }),
      status: async () => {
        throw new Error('Cancelled stale candidate must not replay');
      },
      upload: async (_asset, id, file) => {
        uploads.push(file);
        return { candidateId: id, status: 'ready', expectedSourceSetRevision: String(revision) };
      },
      expectSource: async () => {
        throw new Error('Published Wallpaper needs no first intent');
      },
      accept: async (_asset, id, expected) => {
        if (uploads.at(-1) === 'stale' && conflict) {
          conflict = false;
          revision++;
          throw new SourceIntakeError('Source set changed', true);
        }
        expect(expected).toBe(String(revision));
        revision++;
        return {
          candidateId: id,
          status: 'accepted',
          sourceId: `source-${revision}`,
          expectedSourceSetRevision: expected,
        };
      },
      cancel: async (_asset, id) => {
        cancellations.push(id);
      },
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { wallpaperId: 'published' });
    batch.addFiles([
      { value: 'good', name: 'good.png' },
      { value: 'stale', name: 'stale.png' },
    ]);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().rows.map((row) => row.status)).toEqual(['accepted', 'failed']);
    const stale = batch.getSnapshot().rows[1];
    if (!stale) throw new Error('Missing stale row');
    batch.retry(stale.id);
    await batch.run(new AbortController().signal);
    expect(uploads).toEqual(['good', 'stale', 'stale']);
    expect(cancellations).toHaveLength(1);
    expect(batch.getSnapshot().rows.map((row) => row.status)).toEqual(['accepted', 'accepted']);
  }
);
it(
  'replays the same supplied bytes to recover a retained inspection instead of polling it forever',
  capabilityTests,
  async () => {
    const wallpaper = {
      wallpaperId: 'published',
      assetId: 'asset',
      sourceId: 'first',
      state: 'published' as const,
      createdAt: 'now',
    };
    const retained = {
      candidateId: 'stopped-inspection',
      status: 'inspecting',
      expectedSourceSetRevision: '1',
    };
    const uploads: string[] = [];
    let polls = 0;
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => wallpaper,
      wallpaper: async () => wallpaper,
      list: async () => ({
        sourceSetRevision: '1',
        sources: [{ sourceId: 'first' }],
        hasPendingCandidates: true,
        candidates: [retained],
      }),
      create: async () => {
        throw new Error('Preserve the retained candidate');
      },
      status: async () => {
        polls++;
        return retained;
      },
      upload: async (_asset, id, file) => {
        expect(id).toBe('stopped-inspection');
        uploads.push(file);
        return { ...retained, status: 'ready' };
      },
      expectSource: async () => {
        throw new Error('Keep original publication');
      },
      accept: async () => ({ ...retained, status: 'accepted', sourceId: 'second' }),
      cancel: async () => {
        throw new Error('Do not replace interrupted work');
      },
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { wallpaperId: 'published' });
    batch.resume({ value: 'same-immutable-bytes', name: 'same.png' }, retained);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().rows[0]).toMatchObject({ status: 'accepted', sourceId: 'second' });
    expect(uploads).toEqual(['same-immutable-bytes']);
    expect(polls).toBe(1);
  }
);
it(
  'reaches a retained ambiguous initial candidate after an earlier rejection while keeping later files fenced',
  capabilityTests,
  async () => {
    const uploads: string[] = [],
      intents: string[] = [];
    const candidates = new Map<
      string,
      { candidateId: string; status: string; expectedSourceSetRevision: string; sourceId?: string }
    >();
    let revision = 0,
      loseAcceptance = true;
    const wallpaper = {
      wallpaperId: 'retained-after-rejection',
      assetId: 'asset',
      sourceId: null,
      state: 'awaiting-source' as const,
      createdAt: 'now',
    };
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => wallpaper,
      wallpaper: async () =>
        revision ? { ...wallpaper, state: 'published', sourceId: 'source-b' } : wallpaper,
      list: async () => ({
        sourceSetRevision: String(revision),
        sources: revision ? [{ sourceId: 'source-b' }] : [],
        hasPendingCandidates: false,
        candidates: [],
      }),
      create: async (_asset, key, expected) => {
        const c = {
          candidateId: key,
          status: 'awaiting-bytes',
          expectedSourceSetRevision: expected,
        };
        candidates.set(key, c);
        return c;
      },
      status: async (_asset, id) => {
        const c = candidates.get(id);
        if (!c) throw new Error('Unknown retained candidate');
        return c;
      },
      upload: async (_asset, id, file) => {
        uploads.push(file);
        const c = {
          candidateId: id,
          status: file === 'a' ? 'rejected' : 'ready',
          expectedSourceSetRevision: String(revision),
        };
        candidates.set(id, c);
        return c;
      },
      expectSource: async (_wallpaper, id) => {
        intents.push(id);
      },
      accept: async (_asset, id, expected) => {
        revision++;
        const c = {
          candidateId: id,
          status: 'accepted',
          expectedSourceSetRevision: expected,
          sourceId: `source-${revision}`,
        };
        candidates.set(id, c);
        if (loseAcceptance) {
          loseAcceptance = false;
          throw new Error('Acceptance response lost');
        }
        return c;
      },
      cancel: async () => {
        throw new Error('Do not supersede ambiguous acceptance');
      },
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { creationKey: 'one-wallpaper' });
    batch.addFiles([
      { value: 'a', name: 'a.png' },
      { value: 'b', name: 'b.png' },
      { value: 'c', name: 'c.png' },
    ]);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().rows.map((row) => row.status)).toEqual([
      'failed',
      'failed',
      'pending',
    ]);
    expect(uploads).toEqual(['a', 'b']);
    await batch.run(new AbortController().signal);
    expect(uploads).toEqual(['a', 'b']);
    const b = batch.getSnapshot().rows[1];
    if (!b) throw new Error('Missing retained B');
    batch.retry(b.id);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().rows.map((row) => row.status)).toEqual([
      'failed',
      'accepted',
      'accepted',
    ]);
    expect(uploads).toEqual(['a', 'b', 'c']);
    expect(intents).toHaveLength(1);
    batch.retry(b.id);
    await batch.run(new AbortController().signal);
    expect(uploads).toEqual(['a', 'b', 'c']);
  }
);

it(
  'captures replacement intent through failure, retry and resumed candidate without repeating publication',
  capabilityTests,
  async () => {
    const wallpaper = {
      wallpaperId: 'published',
      assetId: 'stable-asset',
      sourceId: 'first',
      state: 'published' as const,
      createdAt: 'now',
    };
    const changes: unknown[] = [];
    let failUpload = true;
    let saved = {
      candidateId: 'replacement',
      status: 'awaiting-bytes',
      expectedSourceSetRevision: '5',
      operation: 'replace-one' as const,
      targetSourceId: 'old-source',
    };
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => wallpaper,
      wallpaper: async () => wallpaper,
      list: async () => ({
        sourceSetRevision: '5',
        sources: [{ sourceId: 'old-source' }],
        candidates: [],
        hasPendingCandidates: false,
      }),
      create: async (_asset, _key, revision, _signal, mutation) => {
        changes.push(mutation);
        expect(revision).toBe('5');
        return saved;
      },
      status: async () => saved,
      upload: async () => {
        if (failUpload) {
          failUpload = false;
          throw new Error('Storage temporarily unavailable');
        }
        saved = { ...saved, status: 'ready' };
        return saved;
      },
      accept: async (asset, _id, revision, _correlation, _signal, mutation) => {
        expect(asset).toBe('stable-asset');
        expect(revision).toBe('5');
        changes.push(mutation);
        return { ...saved, status: 'accepted', sourceId: 'new-source' };
      },
      expectSource: async () => {
        throw new Error('Preserve publication and first analysis intent');
      },
      cancel: async () => {},
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { wallpaperId: 'published' });
    expect(
      batch.replace({ value: 'replacement-bytes', name: 'replacement.png' }, 'old-source')
    ).toBe(true);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().rows[0]).toMatchObject({
      status: 'failed',
      targetSourceId: 'old-source',
    });
    const row = batch.getSnapshot().rows[0];
    if (!row) throw new Error('Expected replacement row');
    batch.retry(row.id);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().rows[0]).toMatchObject({
      status: 'accepted',
      sourceId: 'new-source',
    });
    expect(changes).toEqual([
      { operation: 'replace-one', targetSourceId: 'old-source' },
      { operation: 'replace-one', targetSourceId: 'old-source' },
    ]);
    changes.length = 0;
    const resumed = createWallpaperSourceBatch(api, { wallpaperId: 'published' });
    resumed.resume({ value: 'same-bytes', name: 'resumed.png' }, saved);
    await resumed.run(new AbortController().signal);
    expect(changes).toEqual([{ operation: 'replace-one', targetSourceId: 'old-source' }]);
  }
);

it(
  'requires explicit selection of the winner when a competing replacement retires the captured target',
  capabilityTests,
  async () => {
    const { SourceIntakeError } = await import('@/features/wallpaper-creation');
    const wallpaper = {
      wallpaperId: 'published',
      assetId: 'asset',
      sourceId: 'first',
      state: 'published' as const,
      createdAt: 'now',
    };
    let revision = '1',
      activeSource = 'old',
      conflict = true;
    const changes: unknown[] = [];
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => wallpaper,
      wallpaper: async () => wallpaper,
      list: async () => ({
        sourceSetRevision: revision,
        sources: [{ sourceId: activeSource }],
        candidates: [],
        hasPendingCandidates: false,
      }),
      create: async (_asset, key, expected, _signal, mutation) => {
        changes.push(mutation);
        return { candidateId: key, status: 'awaiting-bytes', expectedSourceSetRevision: expected };
      },
      status: async () => {
        throw new Error('Cancel conflicting candidate before explicit retry');
      },
      upload: async (_asset, id) => ({
        candidateId: id,
        status: 'ready',
        expectedSourceSetRevision: revision,
      }),
      accept: async (_asset, id) => {
        if (conflict) {
          conflict = false;
          revision = '2';
          activeSource = 'winner';
          throw new SourceIntakeError('Sources changed', true);
        }
        return {
          candidateId: id,
          status: 'accepted',
          expectedSourceSetRevision: revision,
          sourceId: 'explicit-replacement',
        };
      },
      expectSource: async () => {
        throw new Error('Keep publication');
      },
      cancel: async () => {},
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { wallpaperId: 'published' });
    batch.replace({ value: 'bytes', name: 'replacement.png' }, 'old');
    await batch.run(new AbortController().signal);
    const row = batch.getSnapshot().rows[0];
    if (!row) throw new Error('Expected conflicting row');
    batch.retry(row.id);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().rows[0]).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('no longer active'),
    });
    expect(changes).toEqual([{ operation: 'replace-one', targetSourceId: 'old' }]);
    batch.replace({ value: 'bytes', name: 'explicit.png' }, 'winner');
    await batch.run(new AbortController().signal);
    expect(changes).toEqual([
      { operation: 'replace-one', targetSourceId: 'old' },
      { operation: 'replace-one', targetSourceId: 'winner' },
    ]);
    expect(batch.getSnapshot().rows[1]).toMatchObject({ status: 'accepted' });
  }
);

it.each(['accepted', 'rejected'])(
  'admits more work after 16 %s outcomes while retaining independent retry and saved recovery',
  capabilityTests,
  async (outcome) => {
    const wallpaper = {
      wallpaperId: 'published',
      assetId: 'asset',
      sourceId: 'first',
      state: 'published' as const,
      createdAt: 'now',
    };
    let rejected = outcome === 'rejected';
    const uploads: string[] = [];
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => wallpaper,
      wallpaper: async () => wallpaper,
      list: async () => ({
        sourceSetRevision: '1',
        sources: [{ sourceId: 'first' }],
        candidates: [],
        hasPendingCandidates: false,
      }),
      create: async (_asset, id) => ({
        candidateId: id,
        expectedSourceSetRevision: '1',
        status: 'awaiting-bytes',
      }),
      status: async (_asset, id) => ({
        candidateId: id,
        expectedSourceSetRevision: '1',
        status: 'awaiting-bytes',
      }),
      upload: async (_asset, id, file) => {
        uploads.push(file);
        return {
          candidateId: id,
          expectedSourceSetRevision: '1',
          status: rejected ? 'rejected' : 'ready',
        };
      },
      accept: async (_asset, id) => ({
        candidateId: id,
        expectedSourceSetRevision: '1',
        status: 'accepted',
        sourceId: id,
      }),
      expectSource: async () => {
        throw new Error('Preserve publication');
      },
      cancel: async () => {},
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { wallpaperId: 'published' });
    const files = Array.from({ length: 16 }, (_, index) => ({
      name: `file-${index}`,
      value: `file-${index}`,
    }));
    expect(batch.addFiles(files)).toBe(true);
    expect(batch.addFiles([{ name: 'overflow', value: 'overflow' }])).toBe(false);
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().rows).toHaveLength(16);
    expect(batch.addFiles([{ name: 'additional', value: 'additional' }])).toBe(true);
    expect(batch.replace({ name: 'replacement', value: 'replacement' }, 'first')).toBe(true);
    expect(
      batch.resume(
        { name: 'saved', value: 'saved' },
        { candidateId: 'retained', expectedSourceSetRevision: '1', status: 'awaiting-bytes' }
      )
    ).toBe(true);
    const queued = Array.from({ length: 13 }, (_, index) => ({
      name: `queued-${index}`,
      value: `queued-${index}`,
    }));
    expect(batch.addFiles(queued)).toBe(true);
    expect(batch.replace({ name: 'overflow', value: 'overflow' }, 'first')).toBe(false);
    expect(
      batch.resume(
        { name: 'overflow', value: 'overflow' },
        { candidateId: 'overflow', expectedSourceSetRevision: '1', status: 'awaiting-bytes' }
      )
    ).toBe(false);
    rejected = false;
    const first = batch.getSnapshot().rows[0];
    if (!first) throw new Error('Missing first outcome');
    batch.retry(first.id);
    expect(batch.getSnapshot().rows.filter((row) => row.status === 'pending')).toHaveLength(16);
    await batch.run(new AbortController().signal);
    batch.retry(first.id);
    await batch.run(new AbortController().signal);
    expect(
      batch
        .getSnapshot()
        .rows.slice(16)
        .every((row) => row.status === 'accepted')
    ).toBe(true);
    expect(uploads.filter((file) => file === 'file-0')).toHaveLength(
      outcome === 'rejected' ? 2 : 1
    );
  }
);

it(
  'reserves recovery for an ambiguous initial Source when the pending queue is full',
  capabilityTests,
  async () => {
    const wallpaper = {
      wallpaperId: 'saved',
      assetId: 'asset',
      sourceId: null,
      state: 'awaiting-source' as const,
      createdAt: 'now',
    };
    const api: SourceBatchApi<string> = {
      identifier: () => crypto.randomUUID(),
      begin: async () => wallpaper,
      wallpaper: async () => wallpaper,
      list: async () => ({
        sourceSetRevision: '0',
        sources: [],
        candidates: [],
        hasPendingCandidates: false,
      }),
      create: async (_asset, id) => ({
        candidateId: id,
        expectedSourceSetRevision: '0',
        status: 'ready',
      }),
      status: async () => {
        throw new Error('No recovery started yet');
      },
      upload: async () => {
        throw new Error('Already inspected');
      },
      accept: async () => {
        throw new Error('Acceptance response lost');
      },
      expectSource: async () => {},
      cancel: async () => {},
      wait: async () => {},
    };
    const batch = createWallpaperSourceBatch(api, { creationKey: 'saved' });
    batch.addFiles(
      Array.from({ length: 16 }, (_, index) => ({ name: `${index}.png`, value: String(index) }))
    );
    await batch.run(new AbortController().signal);
    expect(batch.getSnapshot().canIntake).toBe(false);
    const first = batch.getSnapshot().rows[0];
    if (!first) throw new Error('Missing ambiguous initial Source');
    expect(first.status).toBe('failed');
    expect(batch.canRetry(first.id)).toBe(true);
    batch.retry(first.id);
    expect(batch.getSnapshot().rows.filter((row) => row.status === 'pending')).toHaveLength(16);
  }
);
