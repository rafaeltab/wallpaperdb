import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { COLOR_ANCHORS, COLOR_ANCHORS_SHA256 } from '@wallpaperdb/events/color-vocabulary';
import { expect, it } from 'vitest';
import { measurePixels } from '../src/capabilities/extraction/index.js';
import { functionalDetailTests } from './helpers/tags.js';

const reference = JSON.parse(
  await readFile(new URL('./fixtures/prototype/expected.json', import.meta.url), 'utf8')
);

it('retains the exact anchor bank, traversal order and original IDs', functionalDetailTests, () => {
  expect(createHash('sha256').update(JSON.stringify(COLOR_ANCHORS)).digest('hex')).toBe(
    reference.anchorSha256
  );
  expect(COLOR_ANCHORS_SHA256).toBe(reference.anchorSha256);
});

// The digest was recorded from the unoptimized calculation at 818043313.
it('keeps the exact measurements of 262,144 evenly spaced colors', functionalDetailTests, () => {
  const digest = createHash('sha256');
  for (let sample = 0; sample < 16; sample++) {
    const rgba = new Uint8Array(128 * 128 * 4);
    for (let pixel = 0; pixel < 128 * 128; pixel++) {
      const color = sample * 128 * 128 + pixel;
      const channels = [color >>> 12, (color >>> 6) & 63, color & 63];
      rgba.set([...channels.map((level) => Math.round((level * 255) / 63)), 255], pixel * 4);
    }
    digest.update(JSON.stringify(measurePixels(rgba)));
  }
  expect(digest.digest('hex')).toBe(
    '49efbec6e6e2e4b9783cb6181e22804ee9df622c3adbd939f453416434795afa'
  );
});
