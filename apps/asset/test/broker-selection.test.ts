import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { GenericContainer, Wait } from 'testcontainers';
import { renderBrokerConfiguration } from '../src/adapters/commands/index.js';
import { parseAuthority } from '../src/authority.js';
import { authorityFixture } from './fixtures/authority.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

const exec = promisify(execFile);
interface Attempt {
  mode: string;
  url: string;
}
/** Runs the attempts in order in one child process and returns each outcome as `<mode> accepted|refused`. */
async function callers(attempts: Attempt[], directory: string, ca?: string) {
  // Only this disposable child trusts the fixture CA. Parent/OS trust is unchanged.
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      ['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot'].includes(key)
    )
  );
  const outcomes = (stdout: unknown) =>
    [...String(stdout).matchAll(/^broker-selection: (.+)$/gm)].map(([, outcome]) => outcome);
  const { stdout } = await exec(
    process.execPath,
    [
      resolve('dist/compiled/test/fixtures/broker-selection.js'),
      join(directory, 'authority.json'),
      ...attempts.flatMap(({ mode, url }) => [mode, url]),
    ],
    {
      cwd: directory,
      env: {
        ...environment,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        ...(ca ? { NODE_EXTRA_CA_CERTS: ca } : {}),
      },
      timeout: 15000,
    }
  ).catch((error: { stdout?: unknown }) => {
    const finished = outcomes(error.stdout).join(', ') || 'none';
    const planned = attempts.map(({ mode }) => mode).join(', ');
    throw new Error(`Broker child stopped. Finished: ${finished}. Planned: ${planned}.`, {
      cause: error,
    });
  });
  return outcomes(stdout);
}
it.each([
  {
    label: 'protected callers',
    modes: ['sources', 'commands', 'notifications', 'operator', 'events'],
  },
  { label: 'cleanup', modes: ['cleanup'] },
])(
  '$label refuses plaintext INFO before authenticating when selecting TLS',
  drivingAdapterIntegrationTests,
  async ({ modes }) => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-broker-selection-'));
    const sockets = new Set<Socket>();
    let authentications = 0;
    let serviceCredentialLeaks = 0;
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.write(
        'INFO {"server_id":"plaintext-fixture","version":"2.10.0","proto":1,"max_payload":1048576,"auth_required":true,"tls_required":false}\r\n'
      );
      socket.on('data', (data) => {
        if (data.includes('CONNECT ')) {
          authentications++;
          // Only synthetic fixture credentials are inspected, never printed or persisted.
          if (data.includes('asset-service_user') && data.includes('service-secret'))
            serviceCredentialLeaks++;

          socket.end("-ERR 'Controlled plaintext authentication rejection'\r\n");
        }
      });
    });
    try {
      await writeFile(join(directory, 'authority.json'), JSON.stringify(authorityFixture()), {
        mode: 0o600,
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing protocol fixture');
      for (const mode of modes) {
        const before = authentications;
        expect(
          await callers([{ mode, url: `tls://127.0.0.1:${address.port}` }], directory)
        ).toEqual([`${mode} refused`]);
        if (mode === 'sources' || mode === 'cleanup')
          expect(serviceCredentialLeaks, `${mode} leaked synthetic service authentication`).toBe(0);
        expect(authentications - before, `${mode} sent authentication to plaintext INFO`).toBe(0);
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each([
  {
    label: 'protected callers',
    modes: ['operator', 'commands', 'notifications', 'sources', 'legacy-setup', 'events'],
  },
  { label: 'cleanup', modes: ['cleanup'] },
])(
  '$label accepts trusted TLS with default verification and preserves protected plaintext',
  drivingAdapterIntegrationTests,
  acceptsTrustedTls
);

async function acceptsTrustedTls({ modes }: { modes: string[] }) {
  const releases: Array<() => Promise<unknown>> = [];
  const failures: unknown[] = [];
  try {
    const directory = await mkdtemp(join(tmpdir(), 'asset-broker-trust-'));
    releases.push(() => rm(directory, { recursive: true, force: true }));
    const cert = join(directory, 'localhost.crt');
    const key = join(directory, 'localhost.key');
    await exec('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ]);
    const authority = parseAuthority(authorityFixture());
    await writeFile(join(directory, 'authority.json'), JSON.stringify(authorityFixture()), {
      mode: 0o600,
    });
    for (const tls of [true, false]) {
      const config = JSON.parse(renderBrokerConfiguration(authority));
      if (tls) config.tls = { cert_file: '/cert.crt', key_file: '/cert.key' };
      const container = await new GenericContainer('nats:2.10-alpine')
        .withCopyContentToContainer([
          { content: JSON.stringify(config), target: '/asset.conf' },
          { content: await readFile(cert), target: '/cert.crt' },
          { content: await readFile(key), target: '/cert.key' },
        ])
        .withCommand(['-c', '/asset.conf'])
        .withExposedPorts(4222)
        .withWaitStrategy(Wait.forLogMessage('Server is ready'))
        .start();
      releases.push(() => container.stop());
      const url = `${tls ? 'tls' : 'nats'}://${container.getHost()}:${container.getMappedPort(4222)}`;
      if (tls) {
        const untrusted = [
          'operator',
          ...modes.filter((mode) => mode !== 'legacy-setup' && mode !== 'events'),
        ];
        expect(
          await callers(
            untrusted.map((mode) => ({ mode, url })),
            directory
          ),
          'accepted an untrusted certificate'
        ).toEqual(untrusted.map((mode) => `${mode} refused`));
      }
      const accepted = [
        ...(tls ? [] : [{ mode: 'operator', url: url.replace('nats://', '') }]),
        ...modes.map((mode) => ({ mode, url })),
      ];
      expect(await callers(accepted, directory, tls ? cert : undefined)).toEqual(
        accepted.map(({ mode }) => `${mode} accepted`)
      );
      await container.stop();
    }
  } catch (error) {
    failures.push(error);
  } finally {
    for (const release of releases.reverse()) {
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Broker trust contract failed');
}
