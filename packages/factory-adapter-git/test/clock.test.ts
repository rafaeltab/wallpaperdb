import { Effect, Exit } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { drivenAdapterUnitTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { systemTime } from '../src/index.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it(
  'returns the current validated system timestamp in milliseconds',
  drivenAdapterUnitTests,
  async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_760_000_000_000);
    const now = await Effect.runPromise(systemTime.now());
    expect(now).toBe(1_760_000_000_000);
  }
);

it(
  'reports Unavailable when the system clock produces an invalid timestamp',
  drivenAdapterUnitTests,
  async () => {
    vi.spyOn(Date, 'now').mockReturnValue(-1);
    const exit = await Effect.runPromise(Effect.exit(systemTime.now()));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause.reasons[0];
      expect(error?._tag).toBe('Fail');
      if (error && error._tag === 'Fail') {
        expect(error.error).toBeInstanceOf(Unavailable);
        expect(error.error.operation).toBe('clock');
      }
    }
  }
);
