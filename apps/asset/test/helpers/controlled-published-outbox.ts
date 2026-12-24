import { Effect } from 'effect';
import type { OutboxStatus } from '../contracts/published-outbox.js';

export function controlledPublishedOutbox() {
  const rows = new Map<string, { status: OutboxStatus; availableAt: Date }>();
  return {
    add: async (id: string, status: OutboxStatus, availableAt: Date) =>
      void rows.set(id, { status, availableAt }),
    remaining: async () => [...rows.keys()].sort(),
    prune: (cutoff: Date) =>
      Effect.sync(() => {
        const expired = [...rows]
          .filter(([, row]) => row.status === 'published' && row.availableAt <= cutoff)
          .slice(0, 100);
        for (const [id] of expired) rows.delete(id);
        return expired.length;
      }),
    close: async () => {},
  };
}
