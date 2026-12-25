import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Data, Effect } from 'effect';
import { InspectionFailure, type InspectionOutcome } from '../../capabilities/inspection/index.js';
import { maxHdrSourcePixels, type SourceFacts } from '../../capabilities/sources/index.js';
import {
  avifTools,
  decodedPngBytes,
  type HdrToolchain,
  hdrAvifEncoding,
  stageBounded,
} from '../native/index.js';

class Uninspectable extends Data.TaggedError('HdrAvifUninspectable') {}

interface HdrSupplementaryInspection {
  readonly toolchain: HdrToolchain;
  readonly facts: SourceFacts;
  readonly input: AsyncIterable<Uint8Array>;
  /** Reserves scratch bytes, or returns nothing when the shared budget is exhausted. */
  readonly reserve: (bytes: number) => (() => void) | null;
  readonly stagingDir?: string | undefined;
}

const failed = (cause: unknown) =>
  new InspectionFailure({ operation: 'inspect-supplementary', cause });

/** Reads range, gamut, coded depth and alpha coverage of a static PQ or HLG AVIF Source with
 * the pinned HDR tools. Alpha coverage needs the decoded picture, which counts against the
 * staged budget together with the Source bytes. */
export function inspectHdrAvifSource(
  run: HdrSupplementaryInspection
): Effect.Effect<InspectionOutcome, InspectionFailure> {
  const { facts } = run;
  const tools = avifTools({
    toolchain: run.toolchain,
    threads: 1,
    maxPixels: maxHdrSourcePixels,
    onError: (cause, rejected): Uninspectable | InspectionFailure =>
      rejected ? new Uninspectable() : failed(cause),
  });
  return Effect.scoped(
    Effect.gen(function* () {
      if (facts.width * facts.height > maxHdrSourcePixels) return yield* new Uninspectable();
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
      const encoding = hdrAvifEncoding(yield* tools.info(source, true));
      if (!encoding) return yield* new Uninspectable();
      const decoded = join(dir, 'decoded.png');
      const alpha =
        encoding.info.alpha === 'absent'
          ? ('opaque' as const)
          : yield* tools
              .decode(source, decoded)
              .pipe(Effect.andThen(tools.alphaCoverage(decoded, encoding.bits)));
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
