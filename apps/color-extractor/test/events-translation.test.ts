import { expect, it } from 'vitest';
import { headers } from 'nats';
import { translateAnalysisInput } from '../src/adapters/events/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const event = {
  specversion: '1.0',
  id: 'analysis-1',
  source: 'https://wallpaperdb/asset',
  type: 'asset.analysis-input.accepted',
  time: '2026-09-24T10:00:00.000Z',
  datacontenttype: 'application/json',
  correlationid: 'flow',
  causationid: 'source-accept-1',
  causationsource: 'https://wallpaperdb/asset/authors',
  data: {
    assetId: 'asset-1',
    sourceId: 'source-1',
    purpose: 'wallpaper-colors',
    analysisInputId: 'analysis-1',
  },
};
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

it(
  'translates accepted analysis inputs and preserves CloudEvent occurrence and correlation',
  drivingAdapterUnitTests,
  () => {
    expect(translateAnalysisInput(encode(event))).toEqual({
      analysisInputId: 'analysis-1',
      assetId: 'asset-1',
      sourceId: 'source-1',
      occurrence: { source: 'https://wallpaperdb/asset', id: 'analysis-1' },
      timestamp: event.time,
      correlationId: 'flow',
      causationId: 'source-accept-1',
    });
    expect(translateAnalysisInput(encode({ ...event, specversion: '0.3' }))).toBeUndefined();
    expect(translateAnalysisInput(new Uint8Array([0xff]))).toBeUndefined();
  }
);

it('rejects an analysis input with an unsupported purpose', drivingAdapterUnitTests, () => {
  expect(
    translateAnalysisInput(encode({ ...event, data: { ...event.data, purpose: 'other' } }))
  ).toBeUndefined();
});

it.each(['correlationid', 'causationid', 'causationsource'])(
  'requires matching %s across structured and binary envelopes',
  drivingAdapterUnitTests,
  (extension) => {
    const metadata = headers();
    for (const [key, value] of Object.entries({
      specversion: event.specversion,
      source: event.source,
      id: event.id,
      type: event.type,
      time: event.time,
      correlationid: event.correlationid,
      causationid: event.causationid,
      causationsource: event.causationsource,
    }))
      metadata.set(`ce-${key}`, value);
    let bytes = encode(event);
    expect(translateAnalysisInput(bytes, metadata)).toBeDefined();
    metadata.set(`ce-${extension}`, 'https://wallpaperdb/different');
    expect(translateAnalysisInput(bytes, metadata)).toBeUndefined();
    metadata.delete(`ce-${extension}`);
    expect(translateAnalysisInput(bytes, metadata)).toBeUndefined();
    metadata.set(`ce-${extension}`, String(event[extension as keyof typeof event]));
    bytes = encode({ ...event, [extension]: undefined });
    expect(translateAnalysisInput(bytes, metadata)).toBeUndefined();
  }
);
