import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { ConfigProvider, Effect } from 'effect';
import { expect, it } from 'vitest';
import { gatewayProgram } from '../src/bootstrap.js';
import { serviceCompositionTests } from './helpers/tags.js';

it(
  'collects the same bootstrap from an imported module and a deployed child',
  serviceCompositionTests,
  async () => {
    const config = { NODE_ENV: 'invalid' };
    const exit = await Effect.runPromiseExit(
      gatewayProgram.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: config })
        )
      )
    );
    expect(exit._tag).toBe('Failure');

    const child = spawnSync(process.execPath, [resolve('dist/compiled/src/index.mjs')], {
      env: { ...config, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stdout + child.stderr).toBe(1);
    expect(child.stdout).toContain('Gateway failed to start or stop');
  }
);
