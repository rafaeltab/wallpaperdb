import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Data, Effect } from 'effect';
import { InspectionFailure, type InspectionOutcome } from '../../capabilities/inspection/index.js';
import {
  initialRenditionLimits,
  maxHdrSourcePixels,
  type RenditionLimits,
  type SourceFacts,
} from '../../capabilities/sources/index.js';
import {
  animatedHdrPqAvifEncoding,
  avifTools,
  combineAlphaCoverage,
  decodedPngBytes,
  type HdrAvifEncoding,
  type HdrToolchain,
  hdrAvifEncoding,
  stageBounded,
} from '../native/index.js';

class Uninspectable extends Data.TaggedError('HdrAvifUninspectable') {}

type AnimationLimits = Pick<RenditionLimits, 'maxAnimationFrames' | 'maxAnimationPixels'>;

interface HdrSupplementaryInspection {
  readonly toolchain: HdrToolchain;
  readonly facts: SourceFacts;
  readonly input: AsyncIterable<Uint8Array>;
  readonly animationLimits?: AnimationLimits | undefined;
  /** Reserves scratch bytes, or returns nothing when the shared budget is exhausted. */
  readonly reserve: (bytes: number) => (() => void) | null;
  readonly stagingDir?: string | undefined;
}

const failed = (cause: unknown) =>
  new InspectionFailure({ operation: 'inspect-supplementary', cause });

const withinSequenceBounds = (facts: SourceFacts, limits: AnimationLimits) => {
  const frames = facts.animation?.frames ?? 1;
  return (
    facts.width * facts.height <= maxHdrSourcePixels &&
    frames <= limits.maxAnimationFrames &&
    frames * facts.width * facts.height <= limits.maxAnimationPixels
  );
};

function scanAlphaAcrossFrames(
  tools: ReturnType<typeof avifTools<Uninspectable | InspectionFailure>>,
  source: string,
  decoded: string,
  encoding: HdrAvifEncoding
) {
  if (encoding.info.alpha === 'absent') return Effect.succeed('opaque' as const);
  return Effect.gen(function* () {
    let coverage: 'opaque' | 'binary' | 'fractional' = 'opaque';
    for (let index = 0; index < encoding.info.frames; index++) {
      if (encoding.info.frames > 1) yield* tools.decodeFrame(source, index, decoded);
      else yield* tools.decode(source, decoded);
      const frame = yield* tools.alphaCoverage(decoded, encoding.bits);
      coverage = combineAlphaCoverage(coverage, frame);
      if (coverage === 'fractional') return coverage;
    }
    return coverage;
  });
}

/** Reads range, gamut, coded depth and alpha coverage of a static PQ/HLG or animated PQ AVIF
 * Source with the pinned HDR tools. Alpha coverage scans every frame until fractional alpha is
 * observed, using one decoded frame of scratch space at a time. */
export function inspectHdrAvifSource(
  run: HdrSupplementaryInspection
): Effect.Effect<InspectionOutcome, InspectionFailure> {
  const { facts } = run;
  const limits = run.animationLimits ?? initialRenditionLimits;
  const tools = avifTools({
    toolchain: run.toolchain,
    threads: 1,
    maxPixels: maxHdrSourcePixels,
    onError: (cause, rejected): Uninspectable | InspectionFailure =>
      rejected ? new Uninspectable() : failed(cause),
  });
  return Effect.scoped(
    Effect.gen(function* () {
      if (!withinSequenceBounds(facts, limits)) return yield* new Uninspectable();
      const scratch = facts.byteLength + decodedPngBytes(facts.width, facts.height);
      const release = run.reserve(scratch);
      if (!release) return yield* failed('staged-bytes-limit');
      yield* Effect.addFinalizer(() => Effect.sync(release));
      const dir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(run.stagingDir ?? tmpdir(), 'wallpaperdb-inspection-')),
          catch: failed,
        }),
        (created) => Effect.promise(() => rm(created, { recursive: true, force: true }))
      );
      const source = join(dir, 'input.avif');
      const staged = yield* Effect.tryPromise({
        try: (signal) => stageBounded(run.input, source, facts.byteLength, signal),
        catch: failed,
      });
      // Immutable Source bytes must match their verified intake facts exactly.
      if (staged.byteLength !== facts.byteLength || staged.digest !== facts.digest)
        return yield* failed('Source bytes differ from their facts');
      const info = yield* tools.info(source, true);
      const encoding =
        info && info.frames > 1 ? animatedHdrPqAvifEncoding(info) : hdrAvifEncoding(info);
      if (!encoding) return yield* new Uninspectable();
      if (
        encoding.info.frames > limits.maxAnimationFrames ||
        encoding.info.frames * encoding.info.width * encoding.info.height >
          limits.maxAnimationPixels
      )
        return yield* new Uninspectable();
      const alpha = yield* scanAlphaAcrossFrames(tools, source, join(dir, 'decoded.png'), encoding);
      return {
        kind: 'inspected',
        facts: {
          range: 'hdr',
          gamut: encoding.gamut,
          depth: { kind: 'single', bits: encoding.bits },
          alpha,
        },
      } satisfies InspectionOutcome;
    })
  ).pipe(
    Effect.catchTag('HdrAvifUninspectable', () =>
      Effect.succeed({ kind: 'uninspectable' } satisfies InspectionOutcome)
    )
  );
}
