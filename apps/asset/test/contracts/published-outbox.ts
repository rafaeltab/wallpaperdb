import { Effect } from 'effect';
import { expect, it, type TestOptions } from 'vitest';

export const unpublishedStatuses = ['pending', 'publishing', 'quarantined'] as const;
export type OutboxStatus = 'published' | (typeof unpublishedStatuses)[number];

export interface PublishedOutboxHarness {
  readonly prune: (cutoff: Date) => Effect.Effect<number, unknown>;
  readonly add: (id: string, status: OutboxStatus, availableAt: Date) => Promise<unknown>;
  readonly remaining: () => Promise<readonly string[]>;
  readonly close: () => Promise<unknown>;
}

const cutoff = new Date('2030-01-08T00:00:00.000Z');

export function publishedOutboxContract(
  classification: TestOptions,
  open: () => Promise<PublishedOutboxHarness>
) {
  it('deletes publications up to the cutoff and keeps later ones', classification, async () => {
    const outbox = await open();
    try {
      await outbox.add('before', 'published', new Date(cutoff.getTime() - 1));
      await outbox.add('at', 'published', cutoff);
      await outbox.add('after', 'published', new Date(cutoff.getTime() + 1));
      expect(await Effect.runPromise(outbox.prune(cutoff))).toBe(2);
      expect(await outbox.remaining()).toEqual(['after']);
      expect(await Effect.runPromise(outbox.prune(cutoff))).toBe(0);
    } finally {
      await outbox.close();
    }
  });

  it('never deletes unpublished work, however old', classification, async () => {
    const outbox = await open();
    try {
      for (const status of unpublishedStatuses) await outbox.add(status, status, new Date(0));
      expect(await Effect.runPromise(outbox.prune(cutoff))).toBe(0);
      expect(await outbox.remaining()).toEqual([...unpublishedStatuses].sort());
    } finally {
      await outbox.close();
    }
  });

  it('works through a backlog in bounded batches', classification, async () => {
    const outbox = await open();
    try {
      for (let index = 0; index < 101; index++)
        await outbox.add(`publication-${index}`, 'published', new Date(index));
      const first = await Effect.runPromise(outbox.prune(cutoff));
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThan(101);
      let deleted = first;
      for (let batch = first; batch > 0; deleted += batch)
        batch = await Effect.runPromise(outbox.prune(cutoff));
      expect(deleted).toBe(101);
      expect(await outbox.remaining()).toEqual([]);
    } finally {
      await outbox.close();
    }
  });
}
