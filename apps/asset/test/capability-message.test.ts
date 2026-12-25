import { readFile } from 'node:fs/promises';
import {
  ASSET_CAPABILITIES_MAX_BYTES,
  AssetCapabilitiesCloudEventSchema,
} from '@wallpaperdb/events/schemas';
import { expect, it } from 'vitest';
import { largestCapabilitiesMessage } from '../src/adapters/capability-message/index.js';
import { parseAuthority } from '../src/authority.js';
import { initialSourcePolicies } from '../src/capabilities/sources/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { drivenAdapterUnitTests, functionalDetailTests } from './helpers/tags.js';

const { wallpaper } = initialSourcePolicies;
const largest = (maxActiveSources = wallpaper.maxActiveSources) =>
  largestCapabilitiesMessage({ maxActiveSources, maxAxis: wallpaper.admission.maxAxis });

it(
  'keeps the largest message of the current policy as recorded, within the limit',
  drivenAdapterUnitTests,
  async () => {
    const message = largest();
    if (message.kind !== 'message') throw new Error(`Unpublishable: ${message.cause}`);
    const event = AssetCapabilitiesCloudEventSchema.parse(
      JSON.parse(new TextDecoder().decode(message.data))
    );
    const recorded = JSON.parse(
      await readFile('./test/fixtures/largest-capabilities.json', 'utf8')
    );
    expect({
      rows: event.data.capabilities.length,
      coverage: event.data.capabilities.flatMap((row) => row.coverage).length,
      bytes: message.bytes,
      event,
    }).toEqual(recorded);
    expect(message.bytes).toBeLessThanOrEqual(ASSET_CAPABILITIES_MAX_BYTES);
  }
);

it('refuses a policy whose Assets could outgrow the message limit', functionalDetailTests, () => {
  const raw = authorityFixture();
  const withSources = (maxActiveSources: number) => ({
    ...raw,
    assetTypes: { ...raw.assetTypes, wallpaper: { ...wallpaper, maxActiveSources } },
  });
  expect(() => parseAuthority(withSources(16))).not.toThrow();
  for (const maxActiveSources of [64, Number.MAX_SAFE_INTEGER])
    expect(() => parseAuthority(withSources(maxActiveSources))).toThrow(
      'Asset capabilities could not be announced'
    );
});
