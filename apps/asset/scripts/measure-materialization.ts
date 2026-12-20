/**
 * Repeatable measurement of every implemented SDR materialization path and its effect on
 * on-request delivery, the evidence for the native deadlines and budgets.
 *
 * Plans each configured target with the production `decideMaterialization` over generated,
 * admitted and checksummed Sources, runs every generated target through the production rendition
 * processor on one shared native limiter, and buffers each output as materialization does.
 * Each case repeats `--reps=N` times (default 5) and reports distributions. Separate sections cover
 * exact no-ops, direct processing against stored reuse, and foreground delivery alone against
 * foreground delivery beside background materialization.
 * Run with `make run PACKAGE=asset SCRIPT=measure:materialization`; it prints JSON.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import {
  createWebpAnimationWriter,
  initialNativeLimits,
  nativeWorkLayer,
} from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  decideMaterialization,
  defaultRenditionQualification,
  initialRenditionLimits,
  initialReuseQualityGate,
  initialSourcePolicies,
  MaterializedBytes,
  type MaterializedRendition,
  type RenditionProcessingFacts,
  type RenditionProcessingJob,
  RenditionProcessor,
  resolveMaterialization,
  SourceBytes,
  type SourceFacts,
  type SourceState,
} from '../src/capabilities/sources/index.js';
import {
  materializationProfiles,
  storedInputPlan,
} from '../src/capabilities/sources/rendition-reuse.js';
import { distribution, environment, observe, summarize, type Sample } from './measurement/probe.js';

const reps = Number(
  /^--reps=(\d+)$/.exec(process.argv.find((arg) => arg.startsWith('--reps=')) ?? '')?.[1] ?? 5
);
const limits = initialRenditionLimits;
const sources = new Map<string, Buffer>();
const stored = new Map<string, Buffer>();
const chunked = (body: Buffer) =>
  (async function* () {
    // Storage streams arrive in chunks; 64 KiB matches the S3 client's socket reads.
    for (let offset = 0; offset < body.length; offset += 65536)
      yield body.subarray(offset, offset + 65536);
  })();
const opened = (body: Buffer | undefined) =>
  Effect.sync(() => {
    if (!body) throw new Error('Missing fixture');
    return { bytes: chunked(body), close: () => Effect.void, closed: Effect.void };
  });

const scratchDir = await mkdtemp(join(tmpdir(), 'measure-materialization-'));
const runtime = ManagedRuntime.make(
  renditionProcessorLayer({ timeoutMs: 600000, stagingDir: scratchDir }).pipe(
    Layer.provide(
      Layer.mergeAll(
        nativeWorkLayer(initialNativeLimits),
        Layer.succeed(MaterializedBytes, {
          put: () => Effect.die('unused'),
          reclaim: () => Effect.die('unused'),
          read: (_assetId, input) => opened(stored.get(input.materializedId)),
        }),
        Layer.succeed(SourceBytes, {
          put: () => Effect.die('unused'),
          prepare: () => Effect.die('unused'),
          read: (sourceId) => opened(sources.get(sourceId)),
        })
      )
    )
  )
);

/** Processes one job and buffers its whole output, as materialization does before its put. */
const process1 = (job: RenditionProcessingJob) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const result = yield* (yield* RenditionProcessor).process(job);
      if (result.kind !== 'processed') return { kind: result.kind } as const;
      const chunks: Uint8Array[] = [];
      yield* Effect.promise(async () => {
        for await (const chunk of result.bytes) chunks.push(chunk);
      }).pipe(Effect.ensuring(result.close()));
      return { kind: 'processed' as const, facts: result.facts, output: Buffer.concat(chunks) };
    })
  );
type Processed = Awaited<ReturnType<typeof process1>>;
type Generate = Extract<ReturnType<typeof decideMaterialization>, { kind: 'generate' }>;
type ProcessingPlan = Generate['plan'];

async function repeat(job: RenditionProcessingJob) {
  const samples: Sample[] = [];
  let last: Processed | undefined;
  for (let index = 0; index < reps; index++) {
    const { value, sample } = await observe(scratchDir, () => process1(job));
    samples.push(sample);
    last = value;
  }
  return { samples, last };
}

// Fixtures ---------------------------------------------------------------------------------

function noisyRgb(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  return sharp(raw, { raw: { width, height, channels: 3 } });
}
function translucentNoise(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 4);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  return sharp(raw, { raw: { width, height, channels: 4 } });
}
async function animation(size: number, count: number) {
  const dir = await mkdtemp(join(tmpdir(), 'measure-animation-'));
  try {
    const path = join(dir, 'animation.webp');
    const writer = await createWebpAnimationWriter(path, { width: size, height: size, loop: 0 });
    try {
      for (let index = 0; index < count; index++)
        await writer.add(
          await noisyRgb(size, size)
            .modulate({ hue: index * 9 })
            .webp({ lossless: true, effort: 0 })
            .toBuffer(),
          100
        );
    } finally {
      await writer.close();
    }
    return await sharp(path, { animated: true }).toBuffer();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface Fixture {
  readonly name: string;
  readonly assetType: 'wallpaper' | 'picture';
  readonly group: 'common' | 'boundary';
  readonly bytes: Buffer;
  readonly depthBits?: 8 | 16;
}
async function fixtures(): Promise<Fixture[]> {
  const wallpaper = (name: string, group: Fixture['group'], bytes: Buffer, depthBits?: 16) =>
    ({ name, assetType: 'wallpaper', group, bytes, depthBits }) as const;
  const picture = (name: string, group: Fixture['group'], bytes: Buffer) =>
    ({ name, assetType: 'picture', group, bytes }) as const;
  return [
    wallpaper(
      'jpeg-3840x2160',
      'common',
      await noisyRgb(3840, 2160).jpeg({ quality: 92 }).toBuffer()
    ),
    wallpaper(
      'jpeg-2160x3840',
      'common',
      await noisyRgb(2160, 3840).jpeg({ quality: 92 }).toBuffer()
    ),
    wallpaper(
      'webp-3840x2160',
      'common',
      await noisyRgb(3840, 2160).webp({ quality: 90 }).toBuffer()
    ),
    wallpaper('png-alpha-2560x1440', 'common', await translucentNoise(2560, 1440).png().toBuffer()),
    wallpaper(
      'jpeg-5120x2160',
      'common',
      await noisyRgb(5120, 2160).jpeg({ quality: 92 }).toBuffer()
    ),
    wallpaper(
      'jpeg-7680x4320',
      'boundary',
      await noisyRgb(7680, 4320).jpeg({ quality: 92 }).toBuffer()
    ),
    // The largest accepted wallpaper: 100 MP, kept under the 50 MiB admission by light grain.
    wallpaper(
      'jpeg-13332x7499',
      'boundary',
      await noisyRgb(13332, 7499).blur(1).jpeg({ quality: 92 }).toBuffer()
    ),
    wallpaper(
      'png16-3840x2160',
      'boundary',
      await noisyRgb(3840, 2160).toColourspace('rgb16').png().toBuffer(),
      16
    ),
    picture(
      'webp-alpha-512',
      'common',
      await translucentNoise(512, 512).webp({ lossless: true }).toBuffer()
    ),
    picture('webp-animated-512x40', 'common', await animation(512, 40)),
    picture('webp-animated-512x190', 'boundary', await animation(512, 190)),
  ];
}

const mimeTypes = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;
async function sourceFacts(fixture: Fixture): Promise<SourceFacts> {
  const metadata = await sharp(fixture.bytes, {
    limitInputPixels: false,
    animated: true,
  }).metadata();
  const format = metadata.format as keyof typeof mimeTypes;
  const frames = metadata.pages ?? 1;
  const animated = frames > 1;
  return {
    model: `${animated ? 'animated-' : ''}sdr-${format}`,
    mimeType: mimeTypes[format],
    width: metadata.width ?? 1,
    height: animated ? (metadata.pageHeight ?? 1) : (metadata.height ?? 1),
    byteLength: fixture.bytes.length,
    digest: createHash('sha256').update(fixture.bytes).digest('hex'),
    hasAlpha: metadata.hasAlpha ?? false,
    orientation: 1,
    ...(animated
      ? { animation: { frames, loop: metadata.loop ?? 0, delaysMs: metadata.delay ?? [] } }
      : {}),
  };
}
function admitted(fixture: Fixture, facts: SourceFacts) {
  const { admission } = initialSourcePolicies[fixture.assetType];
  const pixels = facts.width * facts.height;
  if (facts.byteLength > admission.maxBytes || pixels > admission.maxPixels)
    throw new Error(`${fixture.name} exceeds ${fixture.assetType} admission`);
}
function state(fixture: Fixture, facts: SourceFacts): SourceState {
  const sourceId = fixture.name;
  return {
    asset: {
      id: `asset-${fixture.name}`,
      applicationId: fixture.assetType,
      assetType: fixture.assetType,
      owner: { namespace: 'measurement', subject: 'owner' },
    },
    sourceSetRevision: '1',
    deliveryRevision: '1',
    defaultSourceId: sourceId,
    initialAnalysisSourceId: sourceId,
    sources: [{ sourceId, layout: 'asset-layout-1', facts }],
    candidates: [],
    nonterminalCandidateCount: 0,
    inspections: {
      [sourceId]: {
        status: 'inspected',
        facts: {
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: fixture.depthBits ?? 8 },
          alpha: facts.hasAlpha ? 'fractional' : 'opaque',
        },
      },
    },
    materialized: [],
  };
}

/** The initial arrays plus the implemented AVIF and GIF stored paths. */
function configuration() {
  const sdr = { range: 'sdr', gamut: 'srgb' } as const;
  const resolved = resolveMaterialization({
    types: {
      wallpaper: [
        ...initialSourcePolicies.wallpaper.materialization.renditions,
        { w: 3840, h: 2160, format: 'avif', ...sdr },
        { w: 3840, h: 2160, format: 'gif', ...sdr },
        { format: 'avif', ...sdr },
        { format: 'gif', ...sdr },
      ],
      picture: [
        ...initialSourcePolicies.picture.materialization.renditions,
        { w: 312, h: 312, format: 'gif', ...sdr },
      ],
    },
    limits,
    reuse: initialReuseQualityGate,
  });
  if (resolved.kind !== 'valid') throw new Error(resolved.reason);
  return resolved.targets;
}

const describe = (job: RenditionProcessingJob) =>
  `${job.width}x${job.height} ${job.format}${job.motion === 'animated' ? ' animated' : ''}`;
const outputFacts = (facts: RenditionProcessingFacts) => ({
  geometry: `${facts.width}x${facts.height}`,
  frames: facts.animation?.frames ?? 1,
  bytes: facts.byteLength,
});

// Sections ---------------------------------------------------------------------------------

async function materializationCases(fixtureList: readonly Fixture[]) {
  const targets = configuration();
  const cases = [];
  const decisions: Record<string, Record<string, number>> = {};
  const outputs = new Map<
    string,
    { job: RenditionProcessingJob; decision: Generate; result: Processed }
  >();
  for (const fixture of fixtureList) {
    const facts = await sourceFacts(fixture);
    admitted(fixture, facts);
    sources.set(fixture.name, fixture.bytes);
    const asset = state(fixture, facts);
    const tally: Record<string, number> = {};
    for (const target of targets[fixture.assetType] ?? []) {
      const decision = decideMaterialization(
        asset,
        target.request,
        limits,
        defaultRenditionQualification,
        Date.now()
      );
      const key =
        decision.kind === 'generate' || decision.kind === 'source'
          ? decision.kind
          : `${decision.kind} (${'reason' in decision ? decision.reason : ''})`;
      tally[key] = (tally[key] ?? 0) + 1;
      if (decision.kind !== 'generate') continue;
      const job: RenditionProcessingJob = {
        ...decision.plan,
        assetId: asset.asset.id,
        maxOutputBytes: limits.maxOutputBytes,
        readExpiresAt: Date.now() + 3600000,
        storedProfile: decision.profile,
      };
      const { samples, last } = await repeat(job);
      if (last) outputs.set(`${fixture.name} ${describe(job)}`, { job, decision, result: last });
      cases.push({
        group: fixture.group,
        source: fixture.name,
        target: describe(job),
        path: job.path,
        profile: decision.profile,
        decodedPixels: facts.width * facts.height * (facts.animation?.frames ?? 1),
        outcome: last?.kind,
        output: last?.kind === 'processed' ? outputFacts(last.facts) : null,
        ...summarize(samples),
      });
    }
    decisions[fixture.name] = tally;
  }
  return { cases, decisions, outputs };
}

/** Delivery of 1920x1080 from the 8K Source directly, and from its stored 3840x2160 output. */
async function reuseCases(outputs: Awaited<ReturnType<typeof materializationCases>>['outputs']) {
  const source = 'jpeg-7680x4320';
  const direct = outputs.get(`${source} 1920x1080 jpg`);
  const input = outputs.get(`${source} 3840x2160 jpg`);
  if (direct?.result.kind !== 'processed' || input?.result.kind !== 'processed')
    throw new Error('Missing reuse inputs');
  const rendition: MaterializedRendition = {
    materializedId: 'stored-3840x2160',
    sourceId: source,
    sourceDigest: direct.job.sourceFacts.digest,
    profileRevision: input.decision.profile,
    facts: input.result.facts,
    provenance: input.decision.provenance,
  };
  stored.set(rendition.materializedId, input.result.output);
  const sup = {
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
  } as const;
  const onRequest = (plan: ProcessingPlan): RenditionProcessingJob => ({
    ...plan,
    assetId: direct.job.assetId,
    maxOutputBytes: limits.maxOutputBytes,
    readExpiresAt: Date.now() + 3600000,
  });
  const reusedPlan = storedInputPlan(rendition, direct.decision.plan, sup, initialReuseQualityGate);
  const directJob = onRequest(direct.decision.plan);
  const reused = reusedPlan && onRequest(reusedPlan);
  const measured = [];
  for (const [name, job] of [
    ['direct', directJob],
    ['stored-reuse', reused],
  ] as const) {
    if (!job) {
      measured.push({ name, qualified: false });
      continue;
    }
    const { samples, last } = await repeat(job);
    measured.push({
      name,
      qualified: true,
      decodedPixels: job.input ? job.input.facts.width * job.input.facts.height : 7680 * 4320,
      output: last?.kind === 'processed' ? outputFacts(last.facts) : null,
      ...summarize(samples),
    });
  }
  return measured;
}

/** Foreground delivery alone, then beside continuous background materialization. */
async function concurrencyCases(
  outputs: Awaited<ReturnType<typeof materializationCases>>['outputs']
) {
  const foreground = outputs.get('jpeg-7680x4320 1920x1080 jpg')?.job;
  const background = outputs.get('jpeg-7680x4320 3840x2160 avif')?.job;
  if (!foreground || !background) throw new Error('Missing concurrency jobs');
  const onRequest = { ...foreground, storedProfile: undefined };
  const alone = (await repeat(onRequest)).samples;
  let running = true;
  const backgroundWall: number[] = [];
  const loop = (async () => {
    while (running) {
      const started = performance.now();
      await process1(background);
      backgroundWall.push(Math.round(performance.now() - started));
    }
  })();
  // Let the background file start before the first foreground file.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const beside = (await repeat(onRequest)).samples;
  running = false;
  await loop;
  return {
    foreground: describe(onRequest),
    background: describe(background),
    alone: summarize(alone),
    besideBackground: summarize(beside),
    backgroundWallMs: distribution(backgroundWall),
  };
}

try {
  const fixtureList = await fixtures();
  const described = await Promise.all(
    fixtureList.map(async (fixture) => {
      const facts = await sourceFacts(fixture);
      return {
        name: fixture.name,
        group: fixture.group,
        sha256: facts.digest,
        bytes: facts.byteLength,
        geometry: `${facts.width}x${facts.height}`,
        frames: facts.animation?.frames ?? 1,
        alpha: facts.hasAlpha,
        depthBits: fixture.depthBits ?? 8,
      };
    })
  );
  const materialization = await materializationCases(fixtureList);
  const reuse = await reuseCases(materialization.outputs);
  const concurrency = await concurrencyCases(materialization.outputs);
  // Exact no-ops are decided without native work: they never reach the processor or a slot.
  const noOps = Object.values(materialization.decisions).reduce(
    (total, tally) => total + (tally.source ?? 0),
    0
  );
  console.log(
    JSON.stringify(
      {
        environment: await environment(),
        build: {
          profiles: [...materializationProfiles].sort(),
          nativeLimits: initialNativeLimits,
          renditionLimits: limits,
          repetitions: reps,
        },
        fixtures: described,
        decisions: materialization.decisions,
        noOps: { targets: noOps, nativeFiles: 0 },
        cases: materialization.cases,
        reuse,
        concurrency,
      },
      null,
      2
    )
  );
} finally {
  await runtime.dispose();
  await rm(scratchDir, { recursive: true, force: true });
}
