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

describe('inspecting a long picture', drivenAdapterIntegrationTests, () => {
  let displayable: Buffer;
  let longer: Buffer;
  beforeAll(async () => {
    displayable = await noisyAnimation(512, 190, 40);
    longer = await noisyAnimation(512, 191, 40);
  });

  // The HTTP server closes an upload that stays silent for 10 seconds.
  it('finishes before the upload connection times out', { timeout: 10000 }, async () => {
    expect(await inspect(displayable)).toMatchObject({
      model: 'animated-sdr-webp',
      animation: { frames: 190 },
    });
  });

  it('still refuses a damaged frame after the longest displayable part', async () => {
    expect(await inspect(longer)).toMatchObject({ animation: { frames: 191 } });
    const damaged = Buffer.from(longer);
    const image = damaged.lastIndexOf('VP8 ') + 8;
    // Keep the frame header, so only decoding the frame can notice.
    damaged.fill(0xff, image + 10);
    expect(await inspect(damaged)).toEqual({ rejected: 'invalid-image' });
  });

  it('refuses a damaged last frame inside the single decode pass', async () => {
    const damaged = Buffer.from(displayable);
    const image = damaged.lastIndexOf('VP8 ') + 8;
    damaged.fill(0xff, image + 10);
    expect(await inspect(damaged)).toEqual({ rejected: 'invalid-image' });
  });
});
