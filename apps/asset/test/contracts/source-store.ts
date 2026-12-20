import { Cause, Effect, Exit } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type {
  MaterializedRecordsPort,
  MaterializedRendition,
  SourceStorePort,
  SourceState,
} from '../../src/capabilities/sources/index.js';
export const contractSourceState: SourceState = {
  asset: {
    id: 'asset_contract',
    applicationId: 'wallpaper',
    assetType: 'wallpaper',
    owner: { namespace: 'clerk', subject: 'owner' },
  },
  sourceSetRevision: '0',
  deliveryRevision: '0',
  sources: [],
  candidates: [],
  nonterminalCandidateCount: 0,
  defaultSourceId: null,
  initialAnalysisSourceId: null,
};
/** Makes one Source the only active member and the Default. */
const onlySource = (port: SourceStorePort, sourceId: string, digest: string) =>
  Effect.runPromise(
    port.transact('asset_contract', null, (state) => {
      if (!state) throw new Error('Missing Asset');
      state.sources = [
        {
          sourceId,
          layout: 'asset-layout-1',
          facts: {
            model: 'sdr-jpeg',
            mimeType: 'image/jpeg',
            width: 1920,
            height: 1080,
            byteLength: 100,
            digest,
          },
        },
      ];
      state.defaultSourceId = sourceId;
      return { state, result: undefined };
    })
  );
export const storedRendition = (
  materializedId: string,
  digest = 'b'.repeat(64)
): MaterializedRendition => ({
  materializedId,
  sourceId: 'src_stored',
  sourceDigest: '1'.repeat(64),
  profileRevision: 'sdr-hq-1',
  provenance: { path: 'sdr-resize', sdrPrecedence: 'authored-sdr', privacy: 'generated-output-1' },
  facts: {
    width: 960,
    height: 540,
    format: 'jpg',
    mimeType: 'image/jpeg',
    byteLength: 10,
    digest,
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
    orientation: 1,
  },
});
export function sourceStoreContract(
  classification: TestOptions,
  open: () => Promise<{
    port: SourceStorePort;
    records: MaterializedRecordsPort;
    activate: (revision: string) => Promise<unknown>;
    close: () => Promise<unknown>;
  }>
) {
  it(
    'looks up by Asset, detaches state, rolls back callback defects and fences policy changes',
    classification,
    async () => {
      const f = await open();
      const read = () =>
        Effect.runPromise(
          f.port.transact('asset_contract', null, (state) => ({ state, result: state }))
        );
      try {
        expect(
          await Effect.runPromise(
            f.port.transact('asset_unknown', null, (state) => ({ state, result: state }))
          )
        ).toBeNull();
        const before = await read();
        const rollback = new Error('rollback proof');
        const failed = await Effect.runPromiseExit(
          f.port.transact('asset_contract', 'revision-1', (state) => {
            if (!state) throw new Error('Missing Asset');
            state.sourceSetRevision = '99';
            throw rollback;
          })
        );
        expect(Exit.isFailure(failed)).toBe(true);
        if (!Exit.isFailure(failed)) throw new Error('Expected rollback failure');
        expect(Cause.squash(failed.cause)).toBe(rollback);
        expect(await read()).toEqual(before);
        const detached = await read();
        if (!detached) throw new Error('Missing Asset');
        detached.sourceSetRevision = '123';
        expect((await read())?.sourceSetRevision).toBe('0');
        await f.activate('revision-2');
        let called = false;
        await expect(
          Effect.runPromise(
            f.port.transact('asset_contract', 'revision-1', (state) => {
              called = true;
              return { state, result: null };
            })
          )
        ).rejects.toThrow();
        expect(called).toBe(false);
        expect(await read()).toEqual(before);
        await Effect.runPromise(
          f.port.transact('asset_contract', 'revision-2', (state) => {
            if (!state) throw new Error('Missing Asset');
            state.sourceSetRevision = '1';
            return { state, result: null };
          })
        );
        expect((await read())?.sourceSetRevision).toBe('1');
      } finally {
        await f.close();
      }
    }
  );

  it(
    'leaves persisted state unchanged when the change returns a null state',
    classification,
    async () => {
      const f = await open();
      const read = () =>
        Effect.runPromise(
          f.port.transact('asset_contract', null, (state) => ({ state, result: state }))
        );
      try {
        const before = await read();
        expect(
          await Effect.runPromise(
            f.port.transact('asset_contract', null, (state) => {
              if (!state) throw new Error('Missing Asset');
              state.sourceSetRevision = '77';
              state.deliveryRevision = '77';
              return { state: null, result: 'read only' };
            })
          )
        ).toBe('read only');
        expect(await read()).toEqual(before);
      } finally {
        await f.close();
      }
    }
  );

  it(
    'hydrates inspections only when includeInspections is set and never persists them back into state',
    classification,
    async () => {
      const f = await open();
      try {
        await Effect.runPromise(
          f.port.transact('asset_contract', null, (state) => {
            if (!state) throw new Error('Missing Asset');
            state.sources.push({
              sourceId: 'src_contract_1',
              layout: 'asset-layout-1',
              facts: {
                model: 'sdr-jpeg',
                mimeType: 'image/jpeg',
                width: 1920,
                height: 1080,
                byteLength: 100,
                digest: '1'.repeat(64),
                hasAlpha: false,
                orientation: 1,
              },
            });
            state.defaultSourceId = 'src_contract_1';
            state.sourceSetRevision = '1';
            state.deliveryRevision = '1';
            return { state, result: undefined };
          })
        );
        const without = await Effect.runPromise(
          f.port.transact('asset_contract', null, (state) => ({
            state: null,
            result: state?.inspections,
          }))
        );
        expect(without).toBeUndefined();

        const hydrated = await Effect.runPromise(
          f.port.transact(
            'asset_contract',
            null,
            (state) => {
              if (!state) throw new Error('Missing Asset');
              const observed = state.inspections;
              state.inspections = {
                src_contract_1: {
                  status: 'inspected',
                  facts: {
                    range: 'sdr',
                    gamut: 'p3',
                    depth: { kind: 'single', bits: 8 },
                    alpha: 'opaque',
                  },
                },
              };
              return { state, result: observed };
            },
            { includeInspections: true }
          )
        );
        expect(hydrated?.src_contract_1).toMatchObject({ status: 'pending', facts: null });

        const afterPlain = await Effect.runPromise(
          f.port.transact('asset_contract', null, (state) => ({
            state: null,
            result: state?.inspections,
          }))
        );
        expect(afterPlain).toBeUndefined();

        const afterHydrated = await Effect.runPromise(
          f.port.transact(
            'asset_contract',
            null,
            (state) => ({ state: null, result: state?.inspections }),
            { includeInspections: true }
          )
        );
        expect(afterHydrated?.src_contract_1).toMatchObject({ status: 'pending', facts: null });
      } finally {
        await f.close();
      }
    }
  );

  it(
    'records stored renditions of active Sources once and hydrates only current ones on request',
    classification,
    async () => {
      const f = await open();
      const accept = (sourceId: string, digest: string) => onlySource(f.port, sourceId, digest);
      const rendition = storedRendition('a'.repeat(64));
      const record = (value: MaterializedRendition, assetId = 'asset_contract') =>
        Effect.runPromise(f.records.record(assetId, value));
      const hydrated = (includeMaterialized: boolean) =>
        Effect.runPromise(
          f.port.transact(
            'asset_contract',
            null,
            (state) => ({ state: null, result: state?.materialized }),
            { includeMaterialized }
          )
        );
      try {
        expect(await record(rendition)).toBe('unavailable');
        await accept('src_stored', '1'.repeat(64));
        expect(await record(rendition, 'asset_unknown')).toBe('unavailable');
        expect(await record({ ...rendition, sourceDigest: '2'.repeat(64) })).toBe('unavailable');
        expect(await record({ ...rendition, materializedId: 'A'.repeat(64) })).toBe('invalid');
        expect(await record(rendition)).toBe('recorded');
        expect(await record(structuredClone(rendition))).toBe('replayed');
        expect(
          await record({ ...rendition, facts: { ...rendition.facts, digest: 'c'.repeat(64) } })
        ).toBe('conflict');
        expect(await hydrated(false)).toBeUndefined();
        expect(await hydrated(true)).toEqual([rendition]);
        await Effect.runPromise(
          f.port.transact(
            'asset_contract',
            null,
            (state) => {
              if (!state) throw new Error('Missing Asset');
              state.sourceSetRevision = '5';
              return { state, result: undefined };
            },
            { includeMaterialized: true }
          )
        );
        expect(await hydrated(true)).toEqual([rendition]);
        await accept('src_replacement', '3'.repeat(64));
        expect(await hydrated(true)).toEqual([]);
        expect(await record(rendition)).toBe('unavailable');
      } finally {
        await f.close();
      }
    }
  );

  const concurrentRecords = (
    name: string,
    body: (
      f: Awaited<ReturnType<typeof open>>,
      hydrated: () => Promise<readonly MaterializedRendition[]>
    ) => Promise<void>
  ) =>
    it(name, classification, async () => {
      const f = await open();
      const hydrated = () =>
        Effect.runPromise(
          f.port.transact(
            'asset_contract',
            null,
            (state) => ({ state: null, result: state?.materialized ?? [] }),
            { includeMaterialized: true }
          )
        );
      try {
        await onlySource(f.port, 'src_stored', '1'.repeat(64));
        await body(f, hydrated);
      } finally {
        await f.close();
      }
    });

  concurrentRecords('lets exactly one of concurrent differing records win', async (f, hydrated) => {
    const first = storedRendition('c'.repeat(64), 'd'.repeat(64));
    const second = storedRendition('c'.repeat(64), 'e'.repeat(64));
    const outcomes = await Promise.all(
      [first, second].map((value) => Effect.runPromise(f.records.record('asset_contract', value)))
    );
    expect([...outcomes].sort()).toEqual(['conflict', 'recorded']);
    expect(await hydrated()).toEqual([outcomes[0] === 'recorded' ? first : second]);
  });

  concurrentRecords('never makes a record racing a withdrawal current', async (f, hydrated) => {
    for (let attempt = 0; attempt < 8; attempt++) {
      await onlySource(f.port, 'src_stored', '1'.repeat(64));
      const [outcome] = await Promise.all([
        Effect.runPromise(
          f.records.record('asset_contract', storedRendition(`${attempt}`.repeat(64)))
        ),
        onlySource(f.port, `src_next_${attempt}`, '2'.repeat(64)),
      ]);
      expect(['recorded', 'unavailable']).toContain(outcome);
      expect(await hydrated()).toEqual([]);
      expect(
        await Effect.runPromise(
          f.records.record('asset_contract', storedRendition(`${`${attempt}`.repeat(63)}f`))
        )
      ).toBe('unavailable');
    }
  });
}
