import { type Context, Effect } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type { CleanupStore } from '../../src/capabilities/cleanup/index.js';

export interface CommandExpiryHarness {
  readonly port: Pick<Context.Service.Shape<typeof CleanupStore>, 'expireCommands'>;
  readonly record: (id: string, completedAt: Date) => Promise<void>;
  /** Oldest first. */
  readonly remaining: () => Promise<readonly string[]>;
  readonly close: () => Promise<void>;
}

export function commandExpiryContract(
  classification: TestOptions,
  open: () => Promise<CommandExpiryHarness>
) {
  it(
    'forgets the oldest commands up to its limit and never one completed after the given time',
    classification,
    async () => {
      const f = await open();
      const cutoff = new Date('2030-01-31T00:00:00.000Z');
      const expire = (limit: number) => Effect.runPromise(f.port.expireCommands(cutoff, limit));
      try {
        await f.record('newer', new Date('2030-01-31T00:00:00.001Z'));
        await f.record('at-cutoff', cutoff);
        await f.record('oldest', new Date('2029-12-01T00:00:00.000Z'));
        await f.record('older', new Date('2030-01-01T00:00:00.000Z'));
        expect(await expire(2)).toBe(2);
        expect(await f.remaining()).toEqual(['at-cutoff', 'newer']);
        expect(await expire(2)).toBe(1);
        expect(await expire(2)).toBe(0);
        expect(await f.remaining()).toEqual(['newer']);
      } finally {
        await f.close();
      }
    }
  );
}
