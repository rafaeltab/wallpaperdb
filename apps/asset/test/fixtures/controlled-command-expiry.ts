import { Effect } from 'effect';
import type { CommandExpiryHarness } from '../contracts/command-expiry.js';

export function controlledCommandExpiry(): Omit<CommandExpiryHarness, 'close'> {
  const commands = new Map<string, Date>();
  const oldestFirst = () =>
    [...commands].sort(([, left], [, right]) => left.getTime() - right.getTime());
  return {
    port: {
      expireCommands: (completedBefore, limit) =>
        Effect.sync(() => {
          const expired = oldestFirst()
            .filter(([, completedAt]) => completedAt <= completedBefore)
            .slice(0, limit);
          for (const [id] of expired) commands.delete(id);
          return expired.length;
        }),
    },
    record: async (id, completedAt) => {
      commands.set(id, completedAt);
    },
    remaining: async () => oldestFirst().map(([id]) => id),
  };
}
