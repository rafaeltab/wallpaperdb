import { headers } from 'nats';
import { expect, it } from 'vitest';
import { translateAnalysisInput } from '../src/adapters/events/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const attributes = {
  specversion: '1.0',
  source: 'https://wallpaperdb/asset',
  id: 'contract-occurrence',
  type: 'asset.analysis-input.accepted',
  time: '2026-01-01T00:00:00.000Z',
  correlationid: 'workflow',
  causationid: 'command',
  causationsource: 'https://wallpaperdb/asset/authors',
};
const structured = {
  ...attributes,
  datacontenttype: 'application/json',
  data: {
    assetId: 'asset-1',
    sourceId: 'source-1',
    purpose: 'wallpaper-colors',
    analysisInputId: 'contract-occurrence',
  },
};
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const binary = () => {
  const result = headers();
  for (const [key, value] of Object.entries(attributes)) result.set(`ce-${key}`, value);
  return result;
};

const cases = [
  { name: 'structured', payload: encode(structured), accepted: true },
  {
    name: 'matching dual envelopes',
    payload: encode(structured),
    metadata: binary(),
    accepted: true,
  },
  { name: 'invalid UTF-8', payload: new Uint8Array([255]), accepted: false },
  { name: 'invalid JSON', payload: new TextEncoder().encode('{'), accepted: false },
  {
    name: 'invalid structured version',
    payload: encode({ ...structured, specversion: '0.3' }),
    accepted: false,
  },
  ...Object.keys(attributes).flatMap((key) => {
    const changed = binary();
    changed.set(`ce-${key}`, key === 'time' ? '2026-01-02T00:00:00.000Z' : 'other');
    const missing = binary();
    missing.delete(`ce-${key}`);
    const repeated = binary();
    repeated.append(`ce-${key}`, 'conflicting');
    return [
      {
        name: `dual disagreement ${key}`,
        payload: encode(structured),
        metadata: changed,
        accepted: false,
      },
      {
        name: `dual missing ${key}`,
        payload: encode(structured),
        metadata: missing,
        accepted: false,
      },
      {
        name: `repeated binary ${key}`,
        payload: encode(structured),
        metadata: repeated,
        accepted: false,
      },
    ];
  }),
];

it.each(cases)('$name', drivingAdapterUnitTests, ({ payload, metadata, accepted }) => {
  const translated = translateAnalysisInput(payload, metadata);
  expect(translated !== undefined).toBe(accepted);
  if (accepted) {
    expect(translated?.occurrence).toEqual({ source: attributes.source, id: attributes.id });
    expect(translated?.correlationId).toBe(attributes.correlationid);
    expect(translated?.causationId).toBe(attributes.causationid);
  }
});
