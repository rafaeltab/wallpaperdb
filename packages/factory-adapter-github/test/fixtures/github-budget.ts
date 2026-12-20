import { vi } from 'vitest';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { sdkDriver } from '@wallpaperdb/github-tester';

/** Runs work against a repository and a simulated GitHub the SDK reaches in memory. */
export async function withGithub(
  work: (
    host: Awaited<ReturnType<typeof protocol>>,
    stop: AbortController,
    startedAt: number
  ) => Promise<void>,
  startedAt = Date.now()
) {
  const host = await protocol({ github: { driver: sdkDriver(), now: startedAt } }),
    stop = new AbortController();
  try {
    await work(host, stop, startedAt);
  } finally {
    stop.abort();
    vi.useRealTimers();
    await host.cleanup();
  }
}
