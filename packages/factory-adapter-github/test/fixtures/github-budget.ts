import { vi } from 'vitest';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { sdkDriver } from '@wallpaperdb/github-tester';

/** Runs work against the controlled GitHub protocol with its `gh` first on the PATH. */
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
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    await work(host, stop, startedAt);
  } finally {
    stop.abort();
    vi.useRealTimers();
    process.env.PATH = previous.path;
    if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
}
