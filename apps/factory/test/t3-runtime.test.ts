import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { T3RuntimeUnavailable, t3Runtime } from '../src/adapters/t3/index.js';
import { command } from '@wallpaperdb/factory-platform';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'factory-t3-runtime-'));
});
afterEach(() => rm(home, { recursive: true, force: true }));

async function install(version: string, output = version) {
  const directory = join(home, 'runtime', 'versions', version);
  await mkdir(directory, { recursive: true });
  const binary = join(directory, 't3');
  await writeFile(binary, `#!/bin/sh\necho ${output}\n`, { mode: 0o700 });
  return binary;
}
const activate = (state: unknown) =>
  writeFile(
    join(home, 'runtime', 'service-state.json'),
    typeof state === 'string' ? state : JSON.stringify(state)
  );
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable('resolution succeeded'),
    (error: unknown) => {
      expect(error).toBeInstanceOf(T3RuntimeUnavailable);
      return error as T3RuntimeUnavailable;
    }
  );

it(
  'resolves the active runtime for each invocation and verifies each new runtime once',
  drivenAdapterIntegrationTests,
  async () => {
    const old = await install('0.1.11-nightly.20261119.4954', 'old');
    await activate({ protocol: 3, activeVersion: '0.1.11-nightly.20261119.4954' });
    const verified: string[] = [];
    const runtime = t3Runtime({
      home,
      compatible: async (binary) => {
        verified.push(binary);
        return true;
      },
    });

    expect(await runtime.binary()).toBe(old);
    expect((await command(runtime.binary, [], home)).trim()).toBe('old');

    const current = await install('0.1.14-nightly.20261127.5359', 'new');
    await activate({ protocol: 4, activeVersion: '0.1.14-nightly.20261127.5359', unknown: true });
    await rm(join(home, 'runtime', 'versions', '0.1.11-nightly.20261119.4954'), {
      recursive: true,
    });

    expect((await command(runtime.binary, [], home)).trim()).toBe('new');
    expect(await runtime.binary()).toBe(current);
    expect(verified).toEqual([old, current]);
    expect(await runtime.status()).toEqual({ state: 'available', binary: current });
  }
);

const statePath = () => join(home, 'runtime', 'service-state.json');

it('reports missing runtime state with its path', drivenAdapterIntegrationTests, async () => {
  const runtime = t3Runtime({ home, compatible: async () => true });

  expect(await failure(runtime.binary())).toMatchObject({
    reason: 'state-missing',
    path: statePath(),
  });
  expect(await runtime.status()).toEqual({
    state: 'unavailable',
    reason: 'state-missing',
    path: statePath(),
  });
});

it.each([
  ['invalid JSON', '{"activeVersion":'],
  ['no active version', { protocol: 3 }],
  ['a non-string version', { protocol: 3, activeVersion: 3 }],
  ['an empty version', { protocol: 3, activeVersion: '' }],
  ['a path traversal', { protocol: 3, activeVersion: '../escape' }],
  ['an inexact version', { protocol: 3, activeVersion: 'latest' }],
  ['a nested path', { protocol: 3, activeVersion: '1.2.3/../../x' }],
])(
  'reports runtime state with %s as malformed',
  drivenAdapterIntegrationTests,
  async (_case, state) => {
    await mkdir(join(home, 'runtime'), { recursive: true });
    await activate(state);
    const runtime = t3Runtime({ home, compatible: async () => true });

    expect(await failure(runtime.binary())).toMatchObject({
      reason: 'state-malformed',
      path: statePath(),
    });
  }
);

it.skipIf(process.getuid?.() === 0)(
  'reports unreadable runtime state with its path',
  drivenAdapterIntegrationTests,
  async () => {
    await mkdir(join(home, 'runtime'), { recursive: true });
    await activate({ protocol: 3, activeVersion: '1.2.3' });
    await chmod(statePath(), 0o000);
    const runtime = t3Runtime({ home, compatible: async () => true });

    expect(await failure(runtime.binary())).toMatchObject({
      reason: 'state-unreadable',
      path: statePath(),
    });
  }
);

it('reports a missing active binary with its path', drivenAdapterIntegrationTests, async () => {
  await mkdir(join(home, 'runtime'), { recursive: true });
  await activate({ protocol: 3, activeVersion: '1.2.3' });
  const runtime = t3Runtime({ home, compatible: async () => true });
  const binary = join(home, 'runtime', 'versions', '1.2.3', 't3');

  const error = await failure(runtime.binary());
  expect(error).toMatchObject({ reason: 'binary-missing', path: binary });
  expect(error.message).toContain(binary);
  expect(await runtime.status()).toEqual({
    state: 'unavailable',
    reason: 'binary-missing',
    path: binary,
  });
});

it(
  'uses an explicit binary override without reading runtime state',
  drivenAdapterIntegrationTests,
  async () => {
    const binary = await install('override');
    const runtime = t3Runtime({ home, override: binary, compatible: async () => true });

    expect(await runtime.binary()).toBe(binary);
    await rm(binary);
    expect(await failure(runtime.binary())).toMatchObject({
      reason: 'binary-missing',
      path: binary,
    });
  }
);

it.each([
  ['an override inside the versions directory', 'runtime/versions/1.2.3/t3', true],
  ['an override elsewhere', 'bin/t3', false],
  ['no override', undefined, false],
])(
  'reports whether %s pins a T3 version',
  drivenAdapterIntegrationTests,
  (_case, override, pinned) => {
    const runtime = t3Runtime({
      home,
      override: override && join(home, override),
      compatible: async () => true,
    });

    expect(runtime.pinsVersion).toBe(pinned);
  }
);

it(
  'rejects an incompatible runtime until it is replaced',
  drivenAdapterIntegrationTests,
  async () => {
    const binary = await install('1.2.3');
    await activate({ protocol: 3, activeVersion: '1.2.3' });
    let compatible = false;
    const runtime = t3Runtime({ home, compatible: async () => compatible });

    expect(await failure(runtime.binary())).toMatchObject({ reason: 'incompatible', path: binary });
    expect(await runtime.status()).toEqual({
      state: 'unavailable',
      reason: 'incompatible',
      path: binary,
    });
    compatible = true;
    expect(await runtime.binary()).toBe(binary);
  }
);

it(
  'retries a failed interface probe without marking the runtime incompatible',
  drivenAdapterIntegrationTests,
  async () => {
    const binary = await install('1.2.3');
    await activate({ protocol: 3, activeVersion: '1.2.3' });
    const probes: Array<() => Promise<boolean>> = [
      async () => {
        throw Object.assign(new Error('spawn failed'), { code: 'ETXTBSY' });
      },
      async () => true,
    ];
    const runtime = t3Runtime({
      home,
      compatible: () => (probes.shift() as () => Promise<boolean>)(),
    });

    const error = await failure(runtime.binary());
    expect(error).toMatchObject({ reason: 'probe-failed', path: binary });
    expect(error.cause).toMatchObject({ code: 'ETXTBSY' });
    expect(await runtime.status()).toEqual({
      state: 'unavailable',
      reason: 'probe-failed',
      path: binary,
    });
    expect(await runtime.binary()).toBe(binary);
    expect(await runtime.status()).toEqual({ state: 'available', binary });
    expect(probes).toEqual([]);
  }
);

it(
  'stops waiting for a shared probe when one caller aborts',
  drivenAdapterIntegrationTests,
  async () => {
    const binary = await install('1.2.3');
    await activate({ protocol: 3, activeVersion: '1.2.3' });
    let finish = (_compatible: boolean) => {};
    let probes = 0;
    const runtime = t3Runtime({
      home,
      compatible: () => {
        probes++;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    const caller = new AbortController();
    const aborted = runtime.binary(caller.signal);
    const waiting = runtime.binary();
    await vi.waitFor(() => expect(probes).toBe(1));

    caller.abort(new Error('caller deadline'));
    await expect(aborted).rejects.toThrow('caller deadline');
    finish(true);
    expect(await waiting).toBe(binary);
    expect(probes).toBe(1);
  }
);

it(
  'observes a failing probe started by an already aborted caller',
  drivenAdapterIntegrationTests,
  async () => {
    const binary = await install('1.2.3');
    await activate({ protocol: 3, activeVersion: '1.2.3' });
    const runtime = t3Runtime({ home, compatible: async () => false });

    await expect(runtime.binary(AbortSignal.abort(new Error('aborted')))).rejects.toThrow(
      'aborted'
    );
    await vi.waitFor(async () =>
      expect(await runtime.status()).toEqual({
        state: 'unavailable',
        reason: 'incompatible',
        path: binary,
      })
    );
  }
);
