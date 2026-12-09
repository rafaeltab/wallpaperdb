import { once } from 'node:events';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { gitPermissionObservations } from '../src/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

it(
  'opens the configured Git fetch and push transports without publishing a ref or object',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol({ origin: true });
    const remote = join(host.directory, 'remote.git');
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: host.repository, encoding: 'utf8' }).trim();
    try {
      git(['clone', '--bare', '.', remote]);
      git(['remote', 'set-url', '--push', 'origin', remote]);
      git([
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'local only',
      ]);
      const localHead = git(['rev-parse', 'HEAD']);
      expect(
        await Effect.runPromise(
          gitPermissionObservations({
            project: host.repository,
            base: localHead,
            branch: 'main',
          })
        )
      ).toEqual({ 'git-fetch': 'granted', 'git-push': 'granted' });
      expect(
        git([`--git-dir=${remote}`, 'for-each-ref', '--format=%(objectname) %(refname)'])
      ).toBe(`${host.base} refs/heads/main`);
      expect(
        git([`--git-dir=${remote}`, 'cat-file', '--batch-check', '--batch-all-objects'])
      ).not.toContain(localHead);
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'reports missing push credentials when origin requires authentication',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol({ origin: true });
    const challenge = createServer((_request, reply) => {
      reply.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Git fixture"' }).end();
    });
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: host.repository, encoding: 'utf8' }).trim();
    try {
      challenge.listen(0, '127.0.0.1');
      await once(challenge, 'listening');
      const address = challenge.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing local Git fixture address');
      git(['config', 'credential.helper', '']);
      git(['remote', 'set-url', '--push', 'origin', `http://127.0.0.1:${address.port}/repo`]);
      expect(
        await Effect.runPromise(
          gitPermissionObservations({
            project: host.repository,
            base: host.base,
            branch: 'main',
          })
        )
      ).toEqual({ 'git-fetch': 'granted', 'git-push': 'missing' });
    } finally {
      challenge.close();
      await host.cleanup();
    }
  }
);

it(
  'reports unverified permissions when the remote transport fails without an authentication error',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol({ origin: true });
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: host.repository, encoding: 'utf8' }).trim();
    try {
      git(['remote', 'set-url', 'origin', join(host.directory, 'missing-remote.git')]);
      expect(
        await Effect.runPromise(
          gitPermissionObservations({
            project: host.repository,
            base: host.base,
            branch: 'main',
          })
        )
      ).toEqual({ 'git-fetch': 'unverified', 'git-push': 'unverified' });
    } finally {
      await host.cleanup();
    }
  }
);
