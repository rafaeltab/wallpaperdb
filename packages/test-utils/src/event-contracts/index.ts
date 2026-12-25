import { headers, type MsgHdrs } from 'nats';

export interface EnvelopeConformanceCase {
  readonly name: string;
  readonly payload: Uint8Array;
  readonly metadata?: MsgHdrs;
  readonly accepted: boolean;
  readonly expected?: {
    readonly source: string;
    readonly id: string;
    readonly correlationId?: string;
    readonly causationId?: string;
    readonly causationSource?: string;
  };
}

/** Transport invariants shared by consumers; domain interpretation remains application-owned. */
export function publicationEnvelopeConformance(): readonly EnvelopeConformanceCase[] {
  const time = '2026-01-01T00:00:00.000Z';
  const data = {
    wallpaperId: 'contract-wallpaper',
    contributorId: 'contract-profile',
    assetId: 'contract-asset',
    firstSourceId: 'contract-source',
    initialAnalysisSourceId: 'contract-source',
  };
  const attributes = {
    specversion: '1.0',
    source: 'https://wallpaperdb/wallpaper',
    id: 'contract-occurrence',
    type: 'wallpaper.published',
    time,
    correlationid: 'workflow',
    causationid: 'command',
    causationsource: 'https://wallpaperdb/wallpaper/creation',
  };
  const structured = { ...attributes, datacontenttype: 'application/json', data };
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const binary = (values: Record<string, string> = attributes) => {
    const result = headers();
    for (const [key, value] of Object.entries(values)) result.set(`ce-${key}`, value);
    return result;
  };
  const cases: EnvelopeConformanceCase[] = [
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
  ];
  for (const key of Object.keys(attributes)) {
    const changed = binary();
    changed.set(`ce-${key}`, key === 'time' ? '2026-01-02T00:00:00.000Z' : 'other');
    cases.push({
      name: `dual disagreement ${key}`,
      payload: encode(structured),
      metadata: changed,
      accepted: false,
    });
    const missing = binary();
    missing.delete(`ce-${key}`);
    cases.push({
      name: `dual missing ${key}`,
      payload: encode(structured),
      metadata: missing,
      accepted: false,
    });
    const repeated = binary();
    repeated.append(`ce-${key}`, 'conflicting');
    cases.push({
      name: `repeated binary ${key}`,
      payload: encode(structured),
      metadata: repeated,
      accepted: false,
    });
  }
  return cases.map((value) =>
    value.accepted
      ? {
          ...value,
          expected: {
            source: attributes.source,
            id: attributes.id,
            correlationId: attributes.correlationid,
            causationId: attributes.causationid,
            causationSource: attributes.causationsource,
          },
        }
      : value
  );
}
