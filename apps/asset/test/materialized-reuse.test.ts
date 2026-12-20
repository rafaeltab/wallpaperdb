import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  SourceFailure,
  type AcceptedSource,
  type SourceInspection,
} from '../src/capabilities/sources/index.js';
import {
  asset,
  harness,
  jpeg,
  looseGate,
  sdrSrgb,
  stored,
  storedBytes,
} from './fixtures/materialized-reuse.js';
import { capabilityTests } from './helpers/tags.js';

async function drain(bytes: AsyncIterable<Uint8Array>) {
  let length = 0;
  for await (const chunk of bytes) length += chunk.byteLength;
  return length;
}

describe('Materialized rendition reuse', capabilityTests, () => {
  const d = jpeg('d');
  const fullHd = stored('a', d, 1920, 1080);

  it('serves an exact stored output with a stored-identity validator under read protection', async () => {
    const h = harness(asset([d], [fullHd]));
    try {
      const outcome = await h.deliver({ w: 1920 }, { bytes: true });
      if (outcome.kind !== 'rendition' || !outcome.body) throw new Error('Expected bytes');
      expect(outcome.rendition).toEqual({
        sourceId: 'd',
        materializedId: fullHd.materializedId,
        validator: `7.d.${fullHd.materializedId}.${fullHd.facts.digest}`,
        mimeType: 'image/jpeg',
        extension: 'jpg',
        byteLength: fullHd.facts.byteLength,
        facts: fullHd.facts,
      });
      expect(h.protections.size).toBe(1);
      expect(await drain(outcome.body.bytes)).toBe(fullHd.facts.byteLength);
      await Effect.runPromise(outcome.body.close());
      expect(h.protections.size).toBe(0);
      expect(h.storedReads).toEqual([fullHd.materializedId]);
      expect(h.sourceReads).toEqual([]);
      expect(h.jobs).toEqual([]);
    } finally {
      await h.runtime.dispose();
    }
  });

  it('omits unverified stored validators from HEAD and answers a matching one after verifying bytes', async () => {
    const missing = stored('0', d, 1920, 1080);
    const h = harness(asset([d], [fullHd]));
    const fallback = harness(asset([d], [fullHd, missing]), {
      objects: new Map([[`asset_1/${fullHd.materializedId}`, storedBytes('a')]]),
    });
    try {
      const head = await h.deliver({ w: 1920 }, { bytes: false });
      expect(head).toEqual({
        kind: 'rendition',
        rendition: { sourceId: 'd', mimeType: 'image/jpeg', extension: 'jpg' },
      });
      expect(h.storedReads).toEqual([]);
      const validator = `7.d.${fullHd.materializedId}.${fullHd.facts.digest}`;
      expect(
        await h.deliver({ w: 1920 }, { bytes: true, knownValidators: [validator] })
      ).toMatchObject({ kind: 'not-modified', rendition: { validator } });
      expect(h.storedReads).toEqual([fullHd.materializedId]);
      expect(h.protections.size).toBe(0);
      // A validator of stored bytes that no longer verify is not modified-matched.
      const stale = `7.d.${missing.materializedId}.${missing.facts.digest}`;
      expect(
        await fallback.deliver({ w: 1920 }, { bytes: true, knownValidators: [stale] })
      ).toMatchObject({ kind: 'rendition', rendition: { materializedId: fullHd.materializedId } });
    } finally {
      await h.runtime.dispose();
      await fallback.runtime.dispose();
    }
  });

  it('prefers the exact Source over an equal stored output', async () => {
    const h = harness(asset([d], [stored('b', d, 3840, 2160)]));
    try {
      const outcome = await h.deliver({}, { bytes: true });
      expect(outcome).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'd' } });
      if (outcome.kind !== 'rendition') throw new Error('Expected rendition');
      expect(outcome.rendition.materializedId).toBeUndefined();
    } finally {
      await h.runtime.dispose();
    }
  });

  it('re-encodes the smallest qualified stored input instead of processing the Source', async () => {
    const larger = stored('c', d, 2560, 1440);
    const h = harness(asset([d], [larger, fullHd]));
    try {
      const outcome = await h.deliver({ w: 1920, format: 'webp' }, { bytes: false });
      expect(outcome).toMatchObject({
        kind: 'rendition',
        rendition: { sourceId: 'd', mimeType: 'image/webp' },
      });
      const full = await h.deliver({ w: 1920, format: 'webp' }, { bytes: true });
      if (full.kind !== 'rendition') throw new Error('Expected rendition');
      expect(h.jobs.map((job) => job.input?.materializedId)).toEqual([fullHd.materializedId]);
      expect(h.jobs[0]).toMatchObject({
        width: 1920,
        height: 1080,
        format: 'webp',
        gamutOperation: 'keep',
        alphaOperation: { kind: 'keep' },
      });
      expect(full.rendition.materializedId).toBe(fullHd.materializedId);
      expect(full.rendition.validator).toMatch(
        new RegExp(`^7\\.d\\.${fullHd.materializedId}\\.1920x1080\\.`)
      );
    } finally {
      await h.runtime.dispose();
    }
  });

  it('downscales from stored inputs only when the configured gate qualifies that evidence', async () => {
    const larger = stored('c', d, 2560, 1440);
    const strict = harness(asset([d], [larger, fullHd]));
    const loose = harness(asset([d], [larger, fullHd]), { gate: looseGate });
    try {
      await strict.deliver({ w: 1280 }, { bytes: true });
      expect(strict.jobs.map((job) => job.input?.materializedId)).toEqual([undefined]);
      await loose.deliver({ w: 1280 }, { bytes: true });
      expect(loose.jobs.map((job) => job.input?.materializedId)).toEqual([fullHd.materializedId]);
    } finally {
      await strict.runtime.dispose();
      await loose.runtime.dispose();
    }
  });

  it.each([
    ['below the measured 1280x720 targets', d, [1920, 1080], { w: 640 }],
    ['closer than the measured 4:3 downscale', d, [1920, 1080], { w: 1600 }],
    ['from above the measured 3840x2160 inputs', jpeg('l', 7680, 4320), [5120, 2880], { w: 3840 }],
    // 2400 to 1600 is a measured 3:2 factor, so only the 4:3 frame is outside the envelope.
    ['outside the measured 16:9 frame', jpeg('q', 4000, 3000), [2400, 1800], { w: 1600 }],
  ] as const)(
    'downscales from stored inputs only within the measured envelope, not %s',
    async (_, source, [width, height], query) => {
      const h = harness(asset([source], [stored('c', source, width, height)]), {
        gate: looseGate,
      });
      try {
        const outcome = await h.deliver(query, { bytes: true });
        if (outcome.kind !== 'rendition')
          throw new Error(`Expected rendition, got ${outcome.kind}`);
        expect(h.jobs.map((job) => job.input)).toEqual([undefined]);
      } finally {
        await h.runtime.dispose();
      }
    }
  );

  it('never ranks a tone-mapped stored output as authored SDR', async () => {
    const toneMapped = stored(
      '1',
      d,
      1920,
      1080,
      {},
      {
        provenance: { path: 'hdr-to-sdr', sdrPrecedence: 'derived', privacy: 'generated-output-1' },
      }
    );
    const h = harness(asset([d], [toneMapped, fullHd]));
    try {
      expect(await h.deliver({ w: 1920, range: 'sdr' }, { bytes: true })).toMatchObject({
        kind: 'rendition',
        rendition: { materializedId: fullHd.materializedId },
      });
    } finally {
      await h.runtime.dispose();
    }
  });

  it('filters stored outputs with incomplete fidelity before ranking their smaller area', async () => {
    const unsuitable = [
      stored('e', d, 1920, 1080, { gamut: 'p3' }),
      stored('f', d, 1920, 1080, { depth: { kind: 'single', bits: 16 }, format: 'png' }),
      stored('1', d, 1920, 1080, { alpha: 'fractional', format: 'png' }),
      stored('2', d, 1920, 1080, {}, { profileRevision: 'sdr-hq-0' }),
      stored('3', d, 1920, 1080, {}, { sourceDigest: 'e'.repeat(64) }),
      stored('4', d, 1920, 1080, { orientation: 6 }),
      stored('5', d, 1920, 1088),
    ];
    const h = harness(asset([d], unsuitable), { gate: looseGate });
    try {
      for (const query of [{ w: 1920 }, { w: 1920, format: 'webp' }, { w: 1280 }]) {
        const outcome = await h.deliver(query, { bytes: true });
        if (outcome.kind !== 'rendition') throw new Error('Expected rendition');
        expect(outcome.rendition.materializedId).toBeUndefined();
      }
      expect(h.jobs.map((job) => job.input)).toEqual([undefined, undefined, undefined]);
      expect(h.storedReads).toEqual([]);
    } finally {
      await h.runtime.dispose();
    }
  });

  it('never reuses stored pixels whose alpha handling the facts cannot prove', async () => {
    const transparent: AcceptedSource = {
      ...jpeg('t'),
      facts: { ...jpeg('t').facts, model: 'sdr-png', mimeType: 'image/png', hasAlpha: true },
    };
    const fractional: SourceInspection = {
      status: 'inspected',
      facts: {
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        alpha: 'fractional',
      },
    };
    const flattened = stored('a', transparent, 1920, 1080);
    const alpha = harness(asset([transparent], [flattened], 't', { t: fractional }), {
      gate: looseGate,
    });
    try {
      for (const query of [
        { w: 1920, format: 'jpg', transparency: '#ff0000' },
        { w: 1920, format: 'jpg', transparency: 'coerce' },
        { w: 1920, format: 'webp', transparency: '#00ff00' },
        { w: 1280, format: 'jpg', transparency: '#ff0000' },
      ]) {
        const outcome = await alpha.deliver(query, { bytes: true });
        if (outcome.kind !== 'rendition') throw new Error(`Expected rendition for ${query.w}`);
        expect(outcome.rendition.materializedId).toBeUndefined();
      }
      expect(alpha.jobs.map((job) => job.input)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    } finally {
      await alpha.runtime.dispose();
    }
  });

  it('never reuses stored pixels as a still of an animated Source', async () => {
    const moving: AcceptedSource = {
      ...jpeg('m', 512, 512),
      facts: {
        ...jpeg('m', 512, 512).facts,
        model: 'animated-sdr-webp',
        mimeType: 'image/webp',
        animation: { frames: 2, loop: 0, delaysMs: [100, 100] },
      },
    };
    const firstFrame = stored('b', moving, 256, 256, { format: 'webp' });
    const animation = harness(asset([moving], [firstFrame]), { gate: looseGate });
    try {
      const still = await animation.deliver({ w: 256, motion: 'static' }, { bytes: true });
      if (still.kind !== 'rendition') throw new Error('Expected rendition');
      expect(still.rendition.materializedId).toBeUndefined();
      expect(animation.storedReads).toEqual([]);
    } finally {
      await animation.runtime.dispose();
    }
  });

  it.each([
    ['Display-P3', 'image/jpeg', { ...sdrSrgb, gamut: 'p3' }],
    ['16-bit', 'image/png', { ...sdrSrgb, depth: { kind: 'single', bits: 16 } }],
  ] as const)(
    'processes stored inputs of a %s Source only from the Source',
    async (_, mimeType, facts) => {
      const source: AcceptedSource = {
        ...jpeg('s'),
        facts: {
          ...jpeg('s').facts,
          model: mimeType === 'image/png' ? 'sdr-png' : 'sdr-jpeg',
          mimeType,
        },
      };
      const h = harness(
        asset([source], [stored('a', source, 1920, 1080)], 's', {
          s: { status: 'inspected', facts },
        }),
        { gate: looseGate }
      );
      try {
        // The request matches the stored facts, so only the Source scope can refuse the input.
        const outcome = await h.deliver(
          { w: 1920, format: 'webp', gamut: 'srgb', depth: 8 },
          { bytes: true }
        );
        if (outcome.kind !== 'rendition')
          throw new Error(`Expected rendition, got ${outcome.kind}`);
        expect(outcome.rendition.materializedId).toBeUndefined();
        expect(h.jobs.map((job) => job.input)).toEqual([undefined]);
      } finally {
        await h.runtime.dispose();
      }
    }
  );

  it('never serves a stored output larger than the generated output cap as the answer', async () => {
    const oversized = stored('b', d, 1920, 1080, { byteLength: 64 * 1024 * 1024 + 1 });
    const h = harness(asset([d], [oversized]));
    try {
      const outcome = await h.deliver({ w: 1920 }, { bytes: true });
      if (outcome.kind !== 'rendition') throw new Error('Expected rendition');
      // It may still be processed as an input, whose output the cap then bounds.
      expect(h.storedReads).toEqual([]);
      expect(h.jobs).toHaveLength(1);
    } finally {
      await h.runtime.dispose();
    }
  });

  it('ignores stored outputs of withdrawn Sources', async () => {
    const other = jpeg('o');
    const h = harness(asset([d], [fullHd, stored('6', other, 1920, 1080)]));
    try {
      const exact = await h.deliver({ w: 1920 }, { bytes: true });
      expect(exact).toMatchObject({ rendition: { materializedId: fullHd.materializedId } });
      const withdrawn = harness(asset([d], [stored('6', other, 1920, 1080)]));
      try {
        const outcome = await withdrawn.deliver({ w: 1920 }, { bytes: true });
        if (outcome.kind !== 'rendition') throw new Error('Expected rendition');
        expect(outcome.rendition).toMatchObject({ sourceId: 'd' });
        expect(outcome.rendition.materializedId).toBeUndefined();
        expect(withdrawn.storedReads).toEqual([]);
      } finally {
        await withdrawn.runtime.dispose();
      }
    } finally {
      await h.runtime.dispose();
    }
  });

  it('falls back from missing and unsuitable stored bytes to another stored output, then the Source', async () => {
    // Equal stored outputs rank by identity, so stored 7 is tried before stored a.
    const second = stored('7', d, 1920, 1080);
    const missing = harness(asset([d], [fullHd, second]), {
      objects: new Map([[`asset_1/${fullHd.materializedId}`, storedBytes('a')]]),
    });
    const corrupt = harness(asset([d], [fullHd]), {
      // Same length, different bytes: the digest check rejects them.
      objects: new Map([[`asset_1/${fullHd.materializedId}`, storedBytes('b')]]),
    });
    try {
      const fallback = await missing.deliver({ w: 1920 }, { bytes: true });
      expect(fallback).toMatchObject({
        kind: 'rendition',
        rendition: {
          materializedId: fullHd.materializedId,
          validator: `7.d.${fullHd.materializedId}.${fullHd.facts.digest}`,
        },
      });
      expect(missing.storedReads).toEqual([second.materializedId, fullHd.materializedId]);
      expect(missing.protections.size).toBe(1);

      const processed = await corrupt.deliver({ w: 1920 }, { bytes: true });
      if (processed.kind !== 'rendition') throw new Error('Expected rendition');
      expect(processed.rendition.materializedId).toBeUndefined();
      expect(processed.rendition).toMatchObject({ sourceId: 'd', mimeType: 'image/jpeg' });
      expect(processed.rendition.validator).toMatch(/^7\.d\.1920x1080\./);
      expect(corrupt.jobs.map((job) => job.input)).toEqual([undefined]);
      expect(corrupt.protections.size).toBe(0);
    } finally {
      await missing.runtime.dispose();
      await corrupt.runtime.dispose();
    }
  });

  it.each([
    // An input fault, even one whose diagnostic text names a timeout.
    ['fails', new SourceFailure({ operation: 'resize-rendition', cause: 'timeout' })],
    ['exceeds the output limit', 'output-limit-exceeded'],
  ] as const)(
    'falls back to Source processing when processing a stored input %s',
    async (_, failStoredProcessing) => {
      const h = harness(asset([d], [fullHd]), { failStoredProcessing });
      try {
        const outcome = await h.deliver({ w: 1920, format: 'webp' }, { bytes: true });
        if (outcome.kind !== 'rendition') throw new Error('Expected rendition');
        expect(outcome.rendition.materializedId).toBeUndefined();
        expect(h.jobs.map((job) => job.input?.materializedId)).toEqual([
          fullHd.materializedId,
          undefined,
        ]);
        expect(h.protections.size).toBe(0);
      } finally {
        await h.runtime.dispose();
      }
    }
  );

  it.each(['deadline', 'shutdown'] as const)(
    'keeps a %s failure of stored-input processing instead of retrying',
    async (bound) => {
      const failure = new SourceFailure({ operation: 'resize-rendition', cause: 'ended', bound });
      const h = harness(asset([d], [fullHd]), { failStoredProcessing: failure });
      try {
        expect(await h.failure({ w: 1920, format: 'webp' }, { bytes: true })).toBe(failure);
        expect(h.jobs.map((job) => job.input?.materializedId)).toEqual([fullHd.materializedId]);
        expect(h.protections.size).toBe(0);
      } finally {
        await h.runtime.dispose();
      }
    }
  );

  describe('with inherited dimensions', () => {
    const sibling = jpeg('o');
    const fromSibling = stored('b', sibling, 3840, 2160, { format: 'webp' });
    const fromDefault = stored('c', d, 3840, 2160, { format: 'webp' });

    it('processes the eligible Default instead of serving a same-size sibling stored output', async () => {
      const h = harness(asset([d, sibling], [fromSibling]));
      try {
        const outcome = await h.deliver({ format: 'webp' }, { bytes: true });
        expect(outcome).toMatchObject({ kind: 'rendition', rendition: { sourceId: 'd' } });
        expect(h.jobs.map((job) => [job.sourceId, job.input])).toEqual([['d', undefined]]);
        expect(h.storedReads).toEqual([]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it('serves the Default stored output over processing the Default', async () => {
      const h = harness(asset([d, sibling], [fromSibling, fromDefault]));
      try {
        expect(await h.deliver({ format: 'webp' }, { bytes: true })).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'd', materializedId: fromDefault.materializedId },
        });
        expect(h.storedReads).toEqual([fromDefault.materializedId]);
        expect(h.jobs).toEqual([]);
      } finally {
        await h.runtime.dispose();
      }
    });

    it.each([
      ['missing', new Map([[`asset_1/${fromSibling.materializedId}`, storedBytes('b')]])],
      [
        'corrupt',
        new Map([
          [`asset_1/${fromSibling.materializedId}`, storedBytes('b')],
          [`asset_1/${fromDefault.materializedId}`, storedBytes('e')],
        ]),
      ],
    ])(
      'falls back from %s Default stored bytes to the Default Source, not a sibling',
      async (_, objects) => {
        const h = harness(asset([d, sibling], [fromSibling, fromDefault]), { objects });
        try {
          const outcome = await h.deliver({ format: 'webp' }, { bytes: true });
          if (outcome.kind !== 'rendition') throw new Error('Expected rendition');
          expect(outcome.rendition).toMatchObject({ sourceId: 'd' });
          expect(outcome.rendition.materializedId).toBeUndefined();
          expect(h.storedReads).toEqual([fromDefault.materializedId]);
          expect(h.jobs.map((job) => [job.sourceId, job.input])).toEqual([['d', undefined]]);
        } finally {
          await h.runtime.dispose();
        }
      }
    );

    it('serves the stored output of the largest eligible Source when the Default is ineligible', async () => {
      // Wider than the 7680 rendition limit, so the Default cannot be processed.
      const wide = jpeg('w', 8000, 4500);
      const large = jpeg('z');
      const small = jpeg('m', 2560, 1440);
      const fromLarge = stored('5', large, 3840, 2160, { format: 'webp' });
      const fromSmall = stored('4', small, 2560, 1440, { format: 'webp' });
      const h = harness(asset([wide, large, small], [fromLarge, fromSmall]));
      try {
        expect(await h.deliver({ format: 'webp' }, { bytes: true })).toMatchObject({
          kind: 'rendition',
          rendition: { sourceId: 'z', materializedId: fromLarge.materializedId },
        });
        expect(h.storedReads).toEqual([fromLarge.materializedId]);
        expect(h.jobs).toEqual([]);
      } finally {
        await h.runtime.dispose();
      }
    });
  });

  it('ranks equal areas by exact stored output, least processing, Default Source, then identity', async () => {
    const png = {
      ...jpeg('p', 1920, 1080),
      facts: { ...jpeg('p', 1920, 1080).facts, model: 'sdr-png', mimeType: 'image/png' },
    };
    const sixteenBit: SourceInspection = {
      status: 'inspected',
      facts: { range: 'sdr', gamut: 'srgb', depth: { kind: 'single', bits: 16 }, alpha: 'opaque' },
    };
    const other = jpeg('o');
    const fromOther = stored('8', other, 1920, 1080);
    const deep = harness(asset([png, other], [fromOther], 'p', { p: sixteenBit }));
    const shallow = harness(asset([png, other], [fromOther], 'p'));
    const lowest = stored('9', d, 1920, 1080);
    const twins = harness(asset([d], [fullHd, lowest]));
    try {
      // Exact stored output precedes processing the equally sized Default Source.
      expect(await deep.deliver({ w: 1920, format: 'jpg' }, { bytes: true })).toMatchObject({
        rendition: { sourceId: 'o', materializedId: fromOther.materializedId },
      });
      // Re-encoding stored 8 is one step; the 16-bit PNG needs format and depth changes.
      await deep.deliver({ w: 1920, format: 'webp' }, { bytes: true });
      expect(deep.jobs.map((job) => job.input?.materializedId)).toEqual([fromOther.materializedId]);
      // With one step each, the Default Source wins.
      await shallow.deliver({ w: 1920, format: 'webp' }, { bytes: true });
      expect(shallow.jobs.map((job) => [job.sourceId, job.input])).toEqual([['p', undefined]]);
      // Identical stored outputs fall back to the lowest stored identity.
      expect(await twins.deliver({ w: 1920 }, { bytes: true })).toMatchObject({
        rendition: { materializedId: lowest.materializedId },
      });
    } finally {
      await deep.runtime.dispose();
      await shallow.runtime.dispose();
      await twins.runtime.dispose();
    }
  });
});
