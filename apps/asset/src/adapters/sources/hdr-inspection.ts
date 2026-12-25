import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { Data, Effect } from 'effect';
import {
  maxHdrSourcePixels,
  type SourceFacts,
  SourceFailure,
} from '../../capabilities/sources/index.js';
import {
  type AvifInfo,
  avifTools,
  type HdrToolchain,
  hdrAvifEncoding,
  openHdrToolchain,
  stageBounded,
} from '../native/index.js';
import type { StagedByteBudget } from './storage-helpers.js';

type Rejection =
  | 'unsupported-source-model'
  | 'encoded-size-limit'
  | 'noncanonical-picture'
  | 'geometry-limit'
  | 'invalid-image';

class Rejected extends Data.TaggedError('HdrAvifRejected')<{ readonly reason: Rejection }> {}

interface Admission {
  readonly maxBytes: number;
  readonly maxPixels: number;
  readonly maxAxis: number;
  readonly squareSize?: number | undefined;
}

interface HdrInspectionOptions {
  /** The pinned HDR toolchain bundle. Without the qualified build no AVIF is admitted. */
  readonly hdrToolchainDir?: string | undefined;
  readonly stagedBudget: StagedByteBudget;
  readonly stagingDir?: string | undefined;
  /** Claims one storage transfer and returns its release. */
  readonly claim: () => () => void;
  readonly get: (key: string, signal: AbortSignal) => Promise<Readable>;
}

/** Opens the candidate bytes again; the caller's first read only identified the container. */
type OpenCandidate = (signal: AbortSignal) => Promise<Readable>;

interface HdrInspection extends HdrInspectionOptions {
  readonly toolchain: HdrToolchain;
  readonly admission: Admission;
  readonly open: OpenCandidate;
}

const failed = (cause: unknown) => new SourceFailure({ operation: 'inspect-mandatory', cause });

const withinGeometry = (info: AvifInfo, admission: Admission) =>
  info.orientedWidth <= admission.maxAxis &&
  info.orientedHeight <= admission.maxAxis &&
  info.width * info.height <= Math.min(admission.maxPixels, maxHdrSourcePixels);

/** A canonical picture is exactly the square, upright and free of embedded metadata. */
const canonical = (info: AvifInfo, squareSize: number) =>
  info.orientedWidth === squareSize &&
  info.orientedHeight === squareSize &&
  info.orientation === 1 &&
  !info.exif &&
  !info.xmp;

function admit(info: AvifInfo | undefined, admission: Admission) {
  if (!info) return new Rejected({ reason: 'invalid-image' });
  const encoding = hdrAvifEncoding(info);
  if (!encoding) return new Rejected({ reason: 'unsupported-source-model' });
  if (!withinGeometry(info, admission)) return new Rejected({ reason: 'geometry-limit' });
  if (admission.squareSize !== undefined && !canonical(info, admission.squareSize))
    return new Rejected({ reason: 'noncanonical-picture' });
  return encoding;
}

/** Mandatory inspection of an AVIF candidate with the pinned HDR tools: container facts, the
 * admitted static PQ or HLG model, policy geometry, then one complete decode. Decoded pixels
 * are discarded, so only the candidate bytes count against the staged budget. */
function inspectHdrAvifCandidate(run: HdrInspection) {
  const { admission, toolchain } = run;
  const tools = avifTools({
    toolchain,
    threads: 1,
    maxPixels: maxHdrSourcePixels,
    onError: (cause, rejected): Rejected | SourceFailure =>
      rejected ? new Rejected({ reason: 'invalid-image' }) : failed(cause),
  });
  return Effect.scoped(
    Effect.gen(function* () {
      const release = run.stagedBudget.reserve(admission.maxBytes);
      if (!release)
        return yield* new SourceFailure({
          operation: 'inspect-mandatory',
          cause: 'staged-bytes-limit',
          bound: 'capacity',
        });
      yield* Effect.addFinalizer(() => Effect.sync(release));
      const dir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(run.stagingDir ?? tmpdir(), 'wallpaperdb-inspection-')),
          catch: failed,
        }),
        (created) => Effect.promise(() => rm(created, { recursive: true, force: true }))
      );
      const source = join(dir, 'input.avif');
      const discarded = join(dir, 'decoded.png');
      const staged = yield* Effect.tryPromise({
        try: async (signal) => {
          const release = run.claim();
          try {
            const body = await run.open(signal);
            try {
              return await stageBounded(body, source, admission.maxBytes, signal);
            } finally {
              body.destroy();
            }
          } finally {
            release();
          }
        },
        catch: failed,
      });
      if (staged.exceeded) return yield* new Rejected({ reason: 'encoded-size-limit' });
      const admitted = admit(yield* tools.info(source, true), admission);
      if (admitted instanceof Rejected) return yield* admitted;
      yield* Effect.tryPromise({ try: () => symlink('/dev/null', discarded), catch: failed });
      yield* tools.decode(source, discarded);
      const { info, transfer } = admitted;
      const facts: SourceFacts = {
        model: `hdr-${transfer}-avif`,
        mimeType: 'image/avif',
        width: info.orientedWidth,
        height: info.orientedHeight,
        hasAlpha: info.alpha !== 'absent',
        orientation: info.orientation,
        digest: staged.digest,
        byteLength: staged.byteLength,
      };
      return { kind: 'verified' as const, facts };
    })
  ).pipe(
    Effect.catchTag('HdrAvifRejected', (rejected) =>
      Effect.succeed({ kind: 'rejected' as const, reason: rejected.reason })
    )
  );
}

/** Mandatory inspection of AVIF candidates, bound to the toolchain bundle found at start. */
export function hdrAvifInspection(options: HdrInspectionOptions) {
  return Effect.promise(() => openHdrToolchain(options.hdrToolchainDir)).pipe(
    Effect.map(
      (toolchain) => (admission: Admission, key: string) =>
        toolchain
          ? inspectHdrAvifCandidate({
              ...options,
              toolchain,
              admission,
              open: (signal) => options.get(key, signal),
            })
          : Effect.succeed({
              kind: 'rejected' as const,
              reason: 'unsupported-source-model' as const,
            })
    )
  );
}
