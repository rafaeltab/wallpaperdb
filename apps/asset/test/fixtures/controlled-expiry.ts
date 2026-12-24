import { Effect } from 'effect';
import type { ExpiryHarness } from '../contracts/expiry.js';

export function controlledExpiry(): Omit<ExpiryHarness, 'close'> {
  const recorded = new Map<string, Date>();
  const oldestFirst = () =>
    [...recorded].sort(([, left], [, right]) => left.getTime() - right.getTime());
  return {
    expire: (until, limit) =>
      Effect.sync(() => {
        const expired = oldestFirst()
          .filter(([, at]) => at <= until)
          .slice(0, limit);
        for (const [id] of expired) recorded.delete(id);
        return expired.length;
      }),
    record: async (id, at) => {
      recorded.set(id, at);
    },
    remaining: async () => oldestFirst().map(([id]) => id),
  };
}
