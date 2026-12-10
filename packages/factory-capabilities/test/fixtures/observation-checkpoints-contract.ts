import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { ObservationCheckpoints } from '../../src/capabilities/observe/index.js';

export function observationCheckpointsContract(
  name: string,
  open: () => Promise<{
    store: ObservationCheckpoints;
    reopen(): ObservationCheckpoints;
    close(): Promise<void>;
  }>
) {
  it(`${name} returns null for missing streams and isolates independent streams`, async () => {
    const { store, reopen, close } = await open();
    try {
      expect(await Effect.runPromise(store.read('owner'))).toBeNull();
      expect(
        await Effect.runPromise(
          store.publish('owner', 0, {
            sequence: 10,
            value: 'owner-value',
            entities: [{ id: 'item', value: 'owner-entity' }],
          })
        )
      ).toBe(true);
      expect(await Effect.runPromise(store.read('unrelated'))).toBeNull();
      expect(
        await Effect.runPromise(
          store.publish('unrelated', 0, {
            sequence: 3,
            value: 'unrelated-value',
            entities: [{ id: 'item', value: 'unrelated-entity' }],
          })
        )
      ).toBe(true);
      const reopened = reopen();
      expect(await Effect.runPromise(reopened.read('owner'))).toEqual({
        revision: 1,
        sequence: 10,
        value: 'owner-value',
        entities: [{ id: 'item', value: 'owner-entity' }],
      });
      expect(await Effect.runPromise(reopened.read('unrelated'))).toEqual({
        revision: 1,
        sequence: 3,
        value: 'unrelated-value',
        entities: [{ id: 'item', value: 'unrelated-entity' }],
      });
    } finally {
      await close();
    }
  });

  it(`${name} creates revision 1 on expectedRevision 0, applies duplicate and null entity deltas in order, and rejects duplicate creation`, async () => {
    const { store, reopen, close } = await open();
    try {
      expect(
        await Effect.runPromise(
          store.publish('owner', 0, {
            sequence: 10,
            value: 'initial',
            entities: [
              { id: 'b', value: 'keep' },
              { id: 'a', value: 'temporary' },
              { id: 'a', value: null },
              { id: 'c', value: 'v1' },
              { id: 'c', value: 'v2' },
            ],
          })
        )
      ).toBe(true);
      expect(
        await Effect.runPromise(
          store.publish('owner', 0, {
            sequence: 11,
            value: 'duplicate-create',
            entities: [{ id: 'd', value: 'ignored' }],
          })
        )
      ).toBe(false);
      expect(await Effect.runPromise(reopen().read('owner'))).toEqual({
        revision: 1,
        sequence: 10,
        value: 'initial',
        entities: [
          { id: 'b', value: 'keep' },
          { id: 'c', value: 'v2' },
        ],
      });
    } finally {
      await close();
    }
  });

  it(`${name} increments revisions with CAS, fences stale revisions and regressive sequences, and persists across reopen`, async () => {
    const { store, reopen, close } = await open();
    try {
      expect(
        await Effect.runPromise(store.publish('missing', 1, { sequence: 1, value: 'no-base' }))
      ).toBe(false);
      expect(
        await Effect.runPromise(store.publish('owner', 0, { sequence: 10, value: 'pending' }))
      ).toBe(true);
      const second = reopen();
      expect(await Effect.runPromise(second.read('owner'))).toEqual({
        revision: 1,
        sequence: 10,
        value: 'pending',
      });
      expect(
        await Effect.runPromise(second.publish('owner', 1, { sequence: 15, value: 'complete' }))
      ).toBe(true);
      expect(
        await Effect.runPromise(
          store.publish('owner', 1, { sequence: 16, value: 'obsolete snapshot' })
        )
      ).toBe(false);
      expect(
        await Effect.runPromise(store.publish('owner', 2, { sequence: 10, value: 'replay' }))
      ).toBe(false);
      expect(
        await Effect.runPromise(
          store.publish('owner', 2, { sequence: 15, value: 'same-sequence-rewrite' })
        )
      ).toBe(true);
      expect(await Effect.runPromise(reopen().read('owner'))).toEqual({
        revision: 3,
        sequence: 15,
        value: 'same-sequence-rewrite',
      });
    } finally {
      await close();
    }
  });

  it(`${name} merges entity upserts and deletions, atomically replaces entities, and supports recovery overwrites`, async () => {
    const { store, reopen, close } = await open();
    try {
      expect(
        await Effect.runPromise(
          store.publish('owner', 0, {
            sequence: 10,
            value: 'snapshot',
            replaceEntities: true,
            entities: [
              { id: 'receipt', value: 'retained' },
              { id: 'activity', value: 'pending' },
            ],
          })
        )
      ).toBe(true);
      expect(
        await Effect.runPromise(
          store.publish('owner', 1, {
            sequence: 15,
            value: 'updated',
            entities: [{ id: 'activity', value: 'complete' }],
          })
        )
      ).toBe(true);
      expect(
        await Effect.runPromise(
          store.publish('owner', 1, {
            sequence: 16,
            value: 'obsolete',
            entities: [{ id: 'receipt', value: 'wrong' }],
          })
        )
      ).toBe(false);
      const second = reopen();
      expect(await Effect.runPromise(second.read('owner'))).toEqual({
        revision: 2,
        sequence: 15,
        value: 'updated',
        entities: [
          { id: 'activity', value: 'complete' },
          { id: 'receipt', value: 'retained' },
        ],
      });
      expect(
        await Effect.runPromise(
          second.publish('owner', 2, {
            sequence: 20,
            value: 'replacement',
            replaceEntities: true,
            entities: [{ id: 'receipt', value: 'new' }],
          })
        )
      ).toBe(true);
      expect(await Effect.runPromise(second.read('owner'))).toEqual({
        revision: 3,
        sequence: 20,
        value: 'replacement',
        entities: [{ id: 'receipt', value: 'new' }],
      });
      expect(
        await Effect.runPromise(
          second.publish('owner', 3, {
            sequence: 21,
            value: 'removed',
            entities: [{ id: 'receipt', value: null }],
          })
        )
      ).toBe(true);
      expect(await Effect.runPromise(second.read('owner'))).toEqual({
        revision: 4,
        sequence: 21,
        value: 'removed',
      });
      expect(
        await Effect.runPromise(
          second.publish('owner', 4, {
            sequence: 21,
            value: 'invalid cached bytes',
            replaceEntities: true,
          })
        )
      ).toBe(true);
      expect(await Effect.runPromise(reopen().read('owner'))).toEqual({
        revision: 5,
        sequence: 21,
        value: 'invalid cached bytes',
      });
    } finally {
      await close();
    }
  });
}
