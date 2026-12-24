import { setTimeout as delay } from 'node:timers/promises';
import { vi } from 'vitest';

export type SchedulerTicks = ReturnType<typeof schedulerTicks>;

/**
 * A tick takes as long as its work takes, so phases share one deadline that only a stalled
 * scheduler reaches.
 */
export function schedulerTicks(budget: number) {
  const deadline = performance.now() + budget;
  let fireAt = 0;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const poll = async <T>(check: () => T | Promise<T>, fire: boolean): Promise<T> => {
    for (;;) {
      // Every Factory interval shares this clock, so keep its real rate.
      if (fire && performance.now() >= fireAt) {
        fireAt = performance.now() + 1000;
        vi.advanceTimersByTime(1000);
      }
      try {
        return await settledBefore(deadline + 5000, check);
      } catch (error) {
        if (performance.now() > deadline) throw error;
      }
      // biome-ignore lint/plugin/noTestSetTimeout: real-clock polling under fake timers
      await delay(100);
    }
  };
  return {
    until: <T>(check: () => T | Promise<T>) => poll(check, true),
    /** Starts no tick, so the check can wait for the running one. */
    withoutTicks: <T>(check: () => T | Promise<T>) => poll(check, false),
    stop: () => vi.useRealTimers(),
  };
}

async function settledBefore<T>(deadline: number, check: () => T | Promise<T>): Promise<T> {
  const settled = new AbortController();
  // biome-ignore lint/plugin/noTestSetTimeout: bounds a check that never settles
  const expired = delay(deadline - performance.now(), undefined, { signal: settled.signal });
  try {
    return await Promise.race([
      (async () => check())(),
      expired.then(() => {
        throw new Error('The check did not settle before the deadline');
      }),
    ]);
  } finally {
    settled.abort();
  }
}
