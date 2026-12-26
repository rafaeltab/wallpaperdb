import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AcceptedSource,
  processorQualification,
  type RenditionProcessingJob,
  RenditionProcessor,
  type SourceFacts,
  type SupplementaryFacts,
} from '../src/capabilities/sources/index.js';
import { animatedWebp } from './fixtures/animation.js';
import { encodeTransfer, hdrChart, mapColor } from './fixtures/hdr-color.js';
import {
  chartSource,
  createRuntime,
  half,
  job,
  pq10,
  primaries,
  removeHdrScratch,
  transfers,
} from './fixtures/hdr-processing.js';
import { encodeAnimatedAvif } from './fixtures/hdr-tools.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

/** Whether each output Asset generates repeats byte for byte. Only one that does may get an output
 * key, which lets Asset confirm a held copy without encoding it again. */
const repeats = {
  'convert/avif/static': true,
  'convert/gif/animated': true,
  'convert/gif/static': true,
  'convert/jpg/static': true,
  'convert/png/static': true,
  'convert/webp/animated': true,
  'convert/webp/static': true,
  'embedded-sdr-base/webp/static': true,
  'hdr-resize/avif/animated': false,
  'hdr-resize/avif/static': true,
  'hdr-to-sdr/avif/animated': false,
  'hdr-to-sdr/avif/static': true,
  'hdr-to-sdr/jpg/static': true,
  'hdr-to-sdr/png/static': true,
  'hdr-to-sdr/webp/animated': true,
  'hdr-to-sdr/webp/static': true,
  'sdr-resize/jpg/static': true,
  'sdr-resize/png/static': true,
  'sdr-resize/webp/animated': true,
  'sdr-resize/webp/static': true,
} as const;

interface Input {
  readonly name: string;
  readonly body: Buffer;
  readonly facts: Partial<SourceFacts>;
  readonly supplementary: SupplementaryFacts;
}

/** Noise over a gradient, so encoders have detail to decide about, in a size they divide. */
const size = { width: 1536, height: 1024 };
const picture = () => {
  let seed = 7;
  const samples = Buffer.alloc(size.width * size.height * 3);
  for (let i = 0; i < samples.length; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    samples[i] = ((i / samples.length) * 200 + (seed % 48)) & 255;
  }
  return sharp(samples, { raw: { ...size, channels: 3 } });
};

async function sdrInputs(): Promise<Input[]> {
  const supplementary = {
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
  } as const;
  const animation = await animatedWebp(96, 64, 0, [
    { fill: { r: 200, g: 40, b: 40, alpha: 1 }, delayMs: 100 },
    { fill: { r: 40, g: 90, b: 200, alpha: 1 }, delayMs: 140 },
  ]);
  return [
    {
      name: 'jpeg',
      body: await picture().jpeg().toBuffer(),
      facts: { mimeType: 'image/jpeg', ...size },
      supplementary,
    },
    {
      name: 'png',
      body: await picture().png().toBuffer(),
      facts: { mimeType: 'image/png', ...size },
      supplementary,
    },
    {
      name: 'webp',
      body: await picture().webp().toBuffer(),
      facts: { mimeType: 'image/webp', ...size },
      supplementary,
    },
    {
      name: 'animated-webp',
      body: animation,
      facts: {
        mimeType: 'image/webp',
        animation: { frames: 2, loop: 0, delaysMs: [100, 140] },
      },
      supplementary,
    },
  ];
}

async function hdrInputs(): Promise<Input[]> {
  const supplementary = {
    range: 'hdr',
    gamut: 'rec2020',
    depth: { kind: 'single', bits: 10 },
    alpha: 'opaque',
  } as const;
  const light = hdrChart(false);
  const dimmed = {
    ...light,
    data: light.data.map((value, i) => (i % 4 === 3 ? value : value / 2)),
  };
  const frames = [light, dimmed].map((frame) =>
    mapColor(frame, (rgb) => encodeTransfer('pq', 'rec2020', rgb))
  );
  return [
    {
      name: 'gain-map',
      body: readFileSync('./test/fixtures/gain-map/gainmap-android-iso.jpg'),
      facts: { model: 'gain-map-jpeg', mimeType: 'image/jpeg', width: 384, height: 512 },
      supplementary: {
        range: 'hdr',
        gamut: 'p3',
        depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
        alpha: 'opaque',
      },
    },
    { name: 'hdr', body: await chartSource(pq10), facts: {}, supplementary },
    {
      name: 'animated-hdr',
      body: await encodeAnimatedAvif(frames, {
        primaries: primaries.rec2020,
        transfer: transfers.pq,
        matrix: 0,
        bits: 10,
        alpha: false,
        timescale: 1000,
        durations: [300, 700],
        repetitionCount: 'infinite',
      }),
      facts: {
        model: 'animated-hdr-pq-avif',
        animation: { frames: 2, loop: 0, delaysMs: [300, 700] },
      },
      supplementary,
    },
  ];
}

const qualification = processorQualification(true);
const limits = { maxAnimationFrames: 10, maxAnimationPixels: 1_000_000 };

/** A job for every output the service offers for a Source. */
function offeredJobs({ name, body, facts, supplementary }: Input): RenditionProcessingJob[] {
  const base = job(name, body, pq10, half, facts);
  const source: AcceptedSource = {
    sourceId: name,
    facts: base.sourceFacts,
    layout: 'asset-layout-1',
  };
  const { width, height } = base.sourceFacts;
  const target = {
    width: width / 2,
    height: height / 2,
    framing: 'proportional',
    contentWidth: width / 2,
    contentHeight: height / 2,
  } as const;
  return qualification.outputs(source.facts, supplementary, limits).flatMap((output) => {
    const qualified = qualification.qualify({
      source,
      supplementary,
      target: {
        ...output,
        ...target,
        mimeType: `image/${output.format === 'jpg' ? 'jpeg' : output.format}`,
        exactGeometry: false,
        depth: { kind: 'exact', depth: output.depth },
        transparency: { kind: 'coerce' },
      },
    });
    return qualified ? [{ ...base, ...target, ...qualified }] : [];
  });
}

const kindOf = (offered: RenditionProcessingJob) =>
  `${offered.path}/${offered.format}/${offered.motion}`;

describe('generated output that repeats', drivenAdapterIntegrationTests, () => {
  const jobs = new Map<string, RenditionProcessingJob>();
  let digests: ReadonlyMap<string, string>[];
  let keys: ReadonlyMap<string, string | undefined>;

  /** Runs every job once in a new processor. */
  async function run() {
    const { runtime } = await createRuntime();
    try {
      const digested = new Map<string, string>();
      const keyed = new Map<string, string | undefined>();
      for (const [kind, offered] of jobs) {
        const current = { ...offered, readExpiresAt: Date.now() + 60_000 };
        const processor = await runtime.runPromise(RenditionProcessor);
        const result = await runtime.runPromise(processor.process(current));
        if (result.kind !== 'processed') throw new Error(`${kind}: ${result.kind}`);
        const hash = createHash('sha256');
        for await (const chunk of result.bytes) hash.update(chunk);
        digested.set(kind, hash.digest('hex'));
        const { readExpiresAt: _, ...planned } = current;
        keyed.set(kind, processor.outputKey(planned));
      }
      return { digested, keyed };
    } finally {
      await runtime.dispose();
    }
  }

  beforeAll(async () => {
    for (const input of [...(await sdrInputs()), ...(await hdrInputs())])
      for (const offered of offeredJobs(input))
        if (!jobs.has(kindOf(offered))) jobs.set(kindOf(offered), offered);
    // The second round of every kind starts more than a second after its first, so an encoder
    // that records the time to the second gives itself away.
    const first = await run();
    const second = await run();
    digests = [first.digested, second.digested];
    keys = first.keyed;
  }, 300_000);
  afterAll(removeHdrScratch);

  it('is decided for every kind of output the service offers', () => {
    expect([...jobs.keys()].sort()).toEqual(Object.keys(repeats));
  });

  it.each(Object.entries(repeats))('is found out for %s: %s', (kind, repeated) => {
    const [first, second] = digests.map((round) => round.get(kind));
    expect(first).toBeDefined();
    expect(first === second).toBe(repeated);
    expect(keys.get(kind) !== undefined).toBe(repeated);
  });
});
