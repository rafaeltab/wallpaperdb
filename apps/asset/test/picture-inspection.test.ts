import { spawn } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { nativeWorkerPath } from '../src/adapters/native/index.js';
import { initialSourcePolicies } from '../src/capabilities/sources/index.js';
import { noisyAnimation } from './fixtures/animation.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const worker = nativeWorkerPath(
  'inspect-worker',
  new URL('../src/adapters/sources/storage', import.meta.url).href +
    (import.meta.url.endsWith('.ts') ? '.ts' : '.js')
);

async function inspect(picture: Buffer): Promise<unknown> {
  const child = spawn(
    process.execPath,
    [
      ...(worker.endsWith('.mts') ? ['--import', 'tsx'] : []),
      worker,
      JSON.stringify(initialSourcePolicies.picture.admission),
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] }
  );
  child.stdin.end(picture);
  let output = '';
  for await (const part of child.stdout) output += part;
  return JSON.parse(output);
}

describe('inspecting the longest displayable picture', drivenAdapterIntegrationTests, () => {
  let picture: Buffer;
  beforeAll(async () => {
    picture = await noisyAnimation(512, 190, 40);
  });

  // The HTTP server closes an upload that stays silent for 10 seconds.
  it('finishes before the upload connection times out', { timeout: 10000 }, async () => {
    expect(await inspect(picture)).toMatchObject({
      model: 'animated-sdr-webp',
      animation: { frames: 190 },
    });
  });

  it('still refuses a damaged last frame', async () => {
    const damaged = Buffer.from(picture);
    const image = damaged.lastIndexOf('VP8 ') + 8;
    // Keep the frame header, so only decoding the frame can notice.
    damaged.fill(0xff, image + 10);
    expect(await inspect(damaged)).toEqual({ rejected: 'invalid-image' });
  });
});
