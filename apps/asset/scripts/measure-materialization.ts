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
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { initialNativeLimits, nativeWorkLayer } from '../src/adapters/native/index.js';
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
  resolveSourceOperations,
  SourceBytes,
  type SourceFacts,
  type SourceState,
} from '../src/capabilities/sources/index.js';
import {
  materializationProfiles,
  storedInputPlan,
} from '../src/capabilities/sources/rendition-reuse.js';
import {
  assertAdmitted,
  fixtureSourceFacts,
  fixtureSourceState,
  materializationFixtures,
  type MaterializationFixture,
} from './measurement/fixtures.js';
import { distribution, environment, observe, summarize, type Sample } from './measurement/probe.js';

const reps = Number(
  /^--reps=(\d+)$/.exec(process.argv.find((arg) => arg.startsWith('--reps=')) ?? '')?.[1] ?? 5
);
const sourceReadChunkBytes = 65536;
const limits = initialRenditionLimits;
const operations = resolveSourceOperations();
const sources = new Map<string, Buffer>();
const stored = new Map<string, Buffer>();
const chunked = (body: Buffer) =>
  (async function* () {
    // Storage streams arrive in chunks; 64 KiB matches the S3 client's socket reads.
    for (let offset = 0; offset < body.length; offset += sourceReadChunkBytes)
      yield body.subarray(offset, offset + sourceReadChunkBytes);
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

async function materializationCases(fixtureList: readonly MaterializationFixture[]) {
  const targets = configuration();
  const cases = [];
  const decisions: Record<string, Record<string, number>> = {};
  const noOpRequests: {
    asset: SourceState;
    request: (typeof targets)['wallpaper'][number]['request'];
  }[] = [];
  const outputs = new Map<
    string,
    { job: RenditionProcessingJob; decision: Generate; result: Processed }
  >();
  const factsByFixture = new Map<string, SourceFacts>();
  for (const fixture of fixtureList) {
    const facts = await fixtureSourceFacts(fixture);
    assertAdmitted(fixture, facts);
    sources.set(fixture.name, fixture.bytes);
    factsByFixture.set(fixture.name, facts);
    const asset = fixtureSourceState(fixture, facts);
    const tally: Record<string, number> = {};
    const measuredPlans = new Set<string>();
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
      if (decision.kind === 'source') {
        noOpRequests.push({ asset, request: target.request });
        continue;
      }
      if (decision.kind !== 'generate') continue;
      if (measuredPlans.has(decision.resolvedPlan)) continue;
      measuredPlans.add(decision.resolvedPlan);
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
  return { cases, decisions, outputs, noOpRequests, factsByFixture };
}

/** Exact-byte no-ops decide without acquiring a native permit or spawning a child. */
async function noOpCases(
  noOpRequests: Awaited<ReturnType<typeof materializationCases>>['noOpRequests']
) {
  const samples: Sample[] = [];
  for (let index = 0; index < reps; index++) {
    const { sample } = await observe(scratchDir, async () => {
      for (const item of noOpRequests) {
        const decision = decideMaterialization(
          item.asset,
          item.request,
          limits,
          defaultRenditionQualification,
          Date.now()
        );
        if (decision.kind !== 'source') throw new Error('Expected exact no-op');
      }
    });
    samples.push(sample);
  }
  return {
    targets: noOpRequests.length,
    nativeFiles: 0,
    childrenSeenMax: Math.max(0, ...samples.map((sample) => sample.childrenSeen)),
    ...summarize(samples),
  };
}

/** Animated picture delivery on the shared foreground lane (materialization reports animation as
 * unqualified, while on-request delivery still processes animated WebP on the same limiter). */
async function animatedDeliveryCases(factsByFixture: ReadonlyMap<string, SourceFacts>) {
  const results = [];
  for (const [name, group] of [
    ['webp-animated-512x40', 'common'],
    ['webp-animated-512x190', 'boundary'],
  ] as const) {
    const facts = factsByFixture.get(name);
    if (!facts?.animation) throw new Error(`Missing animated fixture ${name}`);
    const job: RenditionProcessingJob = {
      assetId: `asset-${name}`,
      sourceId: name,
      sourceFacts: facts,
      path: 'sdr-resize',
      format: 'webp',
      mimeType: 'image/webp',
      width: 312,
      height: 312,
      framing: 'proportional',
      contentWidth: 312,
      contentHeight: 312,
      motion: 'animated',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'fractional',
      gamutOperation: 'keep',
      alphaOperation: { kind: 'keep' },
      maxOutputBytes: limits.maxOutputBytes,
      readExpiresAt: Date.now() + 3600000,
    };
    const { samples, last } = await repeat(job);
    results.push({
      group,
      source: name,
      target: describe(job),
      path: job.path,
      lane: 'foreground',
      decodedPixels: facts.width * facts.height * facts.animation.frames,
      outcome: last?.kind,
      output: last?.kind === 'processed' ? outputFacts(last.facts) : null,
      ...summarize(samples),
    });
  }
  return results;
}

/** Direct Source processing against qualified stored-input reuse (same-size format conversion
 * from stored 4K JPEG and downscale from stored 1440p PNG), plus unqualified JPEG downscale. */
async function reuseCases(outputs: Awaited<ReturnType<typeof materializationCases>>['outputs']) {
  const sup = {
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
  } as const;
  const onRequest = (assetId: string, plan: ProcessingPlan): RenditionProcessingJob => ({
    ...plan,
    assetId,
    maxOutputBytes: limits.maxOutputBytes,
    readExpiresAt: Date.now() + 3600000,
  });
  const scenarios = [
    {
      name: 'same-size-convert-from-stored-jpg',
      source: 'jpeg-7680x4320',
      storedKey: 'jpeg-7680x4320 3840x2160 jpg',
      baseTarget: 'jpeg-7680x4320 3840x2160 jpg',
      targetFormat: 'webp' as const,
      targetMime: 'image/webp' as const,
      targetPath: 'convert' as const,
    },
    {
      name: 'downscale-from-stored-png',
      source: 'png-3840x2160',
      storedKey: 'png-3840x2160 2560x1440 png',
      baseTarget: 'png-3840x2160 1920x1080 png',
      targetFormat: 'jpg' as const,
      targetMime: 'image/jpeg' as const,
      targetPath: 'convert' as const,
    },
    {
      name: 'unqualified-downscale-from-stored-jpg',
      source: 'jpeg-7680x4320',
      storedKey: 'jpeg-7680x4320 3840x2160 jpg',
      baseTarget: 'jpeg-7680x4320 1920x1080 jpg',
      targetFormat: 'jpg' as const,
      targetMime: 'image/jpeg' as const,
      targetPath: 'sdr-resize' as const,
    },
  ];
  const measured = [];
  for (const scenario of scenarios) {
    const input = outputs.get(scenario.storedKey);
    const base = outputs.get(scenario.baseTarget);
    if (input?.result.kind !== 'processed' || base?.result.kind !== 'processed')
      throw new Error(`Missing reuse inputs for ${scenario.name}`);
    const materializedId = `stored-${scenario.name}`;
    const rendition: MaterializedRendition = {
      materializedId,
      sourceId: scenario.source,
      sourceDigest: base.job.sourceFacts.digest,
      profileRevision: input.decision.profile,
      facts: input.result.facts,
      provenance: input.decision.provenance,
    };
    stored.set(materializedId, input.result.output);
    const directPlan: ProcessingPlan = {
      ...base.decision.plan,
      path: scenario.targetPath,
      format: scenario.targetFormat,
      mimeType: scenario.targetMime,
    };
    const reusedPlan = storedInputPlan(rendition, directPlan, sup, initialReuseQualityGate);
    const directJob = onRequest(base.job.assetId, directPlan);
    const directRun = await repeat(directJob);
    const reusedJob = reusedPlan && onRequest(base.job.assetId, reusedPlan);
    const reusedRun = reusedJob ? await repeat(reusedJob) : undefined;
    measured.push({
      scenario: scenario.name,
      source: scenario.source,
      storedInput: `${rendition.facts.width}x${rendition.facts.height} ${rendition.facts.format}`,
      target: describe(directJob),
      qualified: reusedJob !== undefined,
      direct: {
        decodedPixels: directJob.sourceFacts.width * directJob.sourceFacts.height,
        output: directRun.last?.kind === 'processed' ? outputFacts(directRun.last.facts) : null,
        ...summarize(directRun.samples),
      },
      storedReuse:
        reusedJob && reusedRun
          ? {
              decodedPixels: rendition.facts.width * rendition.facts.height,
              output:
                reusedRun.last?.kind === 'processed' ? outputFacts(reusedRun.last.facts) : null,
              ...summarize(reusedRun.samples),
            }
          : null,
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
    while (running || backgroundWall.length < 2) {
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
  const fixtureList = await materializationFixtures();
  const described = await Promise.all(
    fixtureList.map(async (fixture) => {
      const facts = await fixtureSourceFacts(fixture);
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
  const noOps = await noOpCases(materialization.noOpRequests);
  const animatedDelivery = await animatedDeliveryCases(materialization.factsByFixture);
  const reuse = await reuseCases(materialization.outputs);
  const concurrency = await concurrencyCases(materialization.outputs);
  const maxBufferedPutBytes = Math.max(
    0,
    ...materialization.cases.map((entry) => entry.output?.bytes ?? 0)
  );
  console.log(
    JSON.stringify(
      {
        environment: await environment(),
        build: {
          profiles: [...materializationProfiles].sort(),
          nativeLimits: initialNativeLimits,
          renditionLimits: limits,
          sourceOperations: operations,
          repetitions: reps,
        },
        transferBuffering: {
          sourceReadChunkBytes,
          outputStagedToDisk: true,
          materializationPutBuffersOutput: true,
          maxBufferedPutBytes,
        },
        fixtures: described,
        decisions: materialization.decisions,
        noOps,
        cases: materialization.cases,
        animatedDelivery,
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
