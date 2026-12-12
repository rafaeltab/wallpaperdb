import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import { startFactory } from '../src/composition/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

let host: Awaited<ReturnType<typeof protocol>>;
let home: string;
let running: Awaited<ReturnType<typeof startFactory>> | undefined;
const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };

beforeEach(async () => {
  host = await protocol({ origin: true });
  home = join(host.directory, 't3-home');
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  await host.save({ base: host.base });
  await Effect.runPromise(
    fileScheduleStore(`${host.directory}/state`).save({
      revision: 0,
      concurrency: 1,
      allowance: 1,
      paused: true,
      admissions: [],
    })
  );
});
afterEach(async () => {
  await running?.close();
  running = undefined;
  vi.restoreAllMocks();
  process.env.PATH = previous.path;
  process.env.FACTORY_FIXTURE = previous.fixture;
  await host.cleanup();
});

const log = () => join(host.directory, 'runtime-calls');
/** Each installed version records its own calls, then runs the controlled T3 protocol. */
async function install(version: string) {
  const directory = join(home, 'runtime', 'versions', version);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 't3'),
    `#!/bin/sh\necho "${version} $1 $2" >> '${log()}'\nexec '${host.binary}' "$@"\n`,
    { mode: 0o700 }
  );
  return join(directory, 't3');
}
const activate = (activeVersion: string) =>
  writeFile(
    join(home, 'runtime', 'service-state.json'),
    JSON.stringify({ protocol: 3, activeVersion })
  );
const calls = async () => {
  try {
    return (await readFile(log(), 'utf8')).trim().split('\n');
  } catch {
    return [];
  }
};
const start = (environment: Record<string, string> = {}) =>
  startFactory({
    FACTORY_PROJECT: host.repository,
    ...host.mcpEnvironment,
    ...host.githubEnvironment,
    ...environment,
    FACTORY_T3_PROJECT_ID: 'project-id',
    FACTORY_BASE: host.base,
    FACTORY_T3_HOME: home,
    FACTORY_STATE: `${host.directory}/state`,
    FACTORY_PORT: '0',
  });

it(
  'follows the active T3 runtime across an update without a restart',
  serviceCompositionTests,
  async () => {
    const old = await install('0.1.11-nightly.20261119.4954');
    await activate('0.1.11-nightly.20261119.4954');
    // Run the 15-minute thread inventory often enough to observe the next CLI call.
    const nativeInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation((callback, delay, ...args) =>
      nativeInterval(callback, delay === 900_000 ? 100 : delay, ...args)
    );
    running = await start();

    expect(await calls()).toContain('0.1.11-nightly.20261119.4954 thread start');
    expect((await running.app.inject('/health')).json()).toEqual({
      status: 'ok',
      t3Runtime: { state: 'available', binary: old },
    });

    const current = await install('0.1.14-nightly.20261127.5359');
    await activate('0.1.14-nightly.20261127.5359');
    await rm(join(home, 'runtime', 'versions', '0.1.11-nightly.20261119.4954'), {
      recursive: true,
    });

    await vi.waitFor(
      async () =>
        expect(await calls()).toContain('0.1.14-nightly.20261127.5359 acp-mcp-call t3_thread_list'),
      { timeout: 10000, interval: 50 }
    );
    expect(await calls()).toContain('0.1.14-nightly.20261127.5359 thread start');
    expect((await running.app.inject('/health')).json()).toEqual({
      status: 'ok',
      t3Runtime: { state: 'available', binary: current },
    });
  }
);

it(
  'starts and reports an unavailable T3 runtime with the path involved',
  serviceCompositionTests,
  async () => {
    running = await start();
    const state = join(home, 'runtime', 'service-state.json');

    const missing = await running.app.inject('/health');
    expect(missing.statusCode).toBe(503);
    expect(missing.json()).toEqual({
      status: 'degraded',
      t3Runtime: { state: 'unavailable', reason: 'state-missing', path: state },
    });

    const binary = await install('1.2.3');
    await activate('1.2.3');
    const recovered = await running.app.inject('/health');
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toEqual({
      status: 'ok',
      t3Runtime: { state: 'available', binary },
    });
  }
);

it(
  'starts and reports an installed runtime without the headless thread interface',
  serviceCompositionTests,
  async () => {
    const directory = join(home, 'runtime', 'versions', '1.2.3');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 't3'), '#!/bin/sh\necho "usage: t3 thread start"\n', {
      mode: 0o700,
    });
    await activate('1.2.3');
    running = await start();

    const health = await running.app.inject('/health');
    expect(health.statusCode).toBe(503);
    expect(health.json()).toEqual({
      status: 'degraded',
      t3Runtime: { state: 'unavailable', reason: 'incompatible', path: join(directory, 't3') },
    });
  }
);

it('starts and reports a missing operator override binary', serviceCompositionTests, async () => {
  const override = join(host.directory, 'missing-t3');
  await install('1.2.3');
  await activate('1.2.3');
  running = await start({ FACTORY_T3_BINARY: override });

  const health = await running.app.inject('/health');
  expect(health.statusCode).toBe(503);
  expect(health.json()).toEqual({
    status: 'degraded',
    t3Runtime: { state: 'unavailable', reason: 'binary-missing', path: override },
  });
});
