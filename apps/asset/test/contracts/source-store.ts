import { Cause, Effect, Exit } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type { SourceStorePort, SourceState } from '../../src/capabilities/sources/index.js';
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
export function sourceStoreContract(
  classification: TestOptions,
  open: () => Promise<{
    port: SourceStorePort;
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
}
