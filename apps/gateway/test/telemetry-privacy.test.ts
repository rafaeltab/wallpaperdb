import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { serviceCompositionTests } from './helpers/tags.js';

/** Everything a child process exports to its collector or writes to its standard streams. */
async function recordedTelemetry() {
  const recorded: string[] = [];
  const collector = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      recorded.push(Buffer.concat(chunks).toString('latin1'));
      response.writeHead(200);
      response.end();
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  try {
    const address = collector.address();
    if (!address || typeof address === 'string') throw new Error('Missing collector address');
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['dist/compiled/test/fixtures/telemetry-privacy.js', `http://127.0.0.1:${address.port}`],
        {
          // The fixture's own fetch client would record the addresses it requests.
          env: { ...process.env, OTEL_NODE_DISABLED_INSTRUMENTATIONS: 'undici' },
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 20_000,
        }
      );
      const output: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => output.push(chunk));
      child.once('error', reject);
      child.once('close', (code) => {
        const written = Buffer.concat(output).toString();
        recorded.push(written);
        if (code === 0) resolve();
        else reject(new Error(written));
      });
    });
    return recorded.join('\n');
  } finally {
    collector.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      collector.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

it(
  'keeps Handles, query text and OpenSearch reasons out of production logs and traces',
  serviceCompositionTests,
  async () => {
    const telemetry = await recordedTelemetry();
    for (const control of [
      '/graphql',
      'privacy.export.control',
      'privacy.log.control',
      'parsing_exception',
    ])
      expect(telemetry.includes(control), control).toBe(true);
    expect(telemetry.match(/private-?\w+-?marker/gi) ?? []).toEqual([]);
  }
);
