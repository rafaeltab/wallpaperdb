import type {
  MaterializedRendition,
  StoredProfile,
  RenditionFormat,
  ReuseQualityGate,
  SourceFacts,
  SupplementaryFacts,
} from './contract.js';
import type { ProcessingPlan } from './processing-plan.js';
import { resolveMaterializationGeometry, sameDepth } from './proportional-geometry.js';

/** The first stored encoding profile, for JPEG, PNG and WebP; see `encodeStored` in the native
 * adapter. Its outputs stay eligible. */
const sdrHq1Profile = 'sdr-hq-1';
/** The stored encoding profile for AVIF and GIF. */
const sdrHq2Profile = 'sdr-hq-2';
/** The profile a new stored output of this format uses: the earliest that encodes it, so
 * JPEG, PNG and WebP keep their `sdr-hq-1` identities. */
export const storedProfileFor = (format: RenditionFormat): StoredProfile =>
  format === 'avif' || format === 'gif' ? sdrHq2Profile : sdrHq1Profile;
/** Encoding profiles whose stored outputs this service can reuse. */
export const materializationProfiles: ReadonlySet<string> = new Set<StoredProfile>([
  sdrHq1Profile,
  sdrHq2Profile,
]);

export type ReuseGeometry = 'same-size' | 'downscale';
type ReusableFormat = 'jpg' | 'png' | 'webp' | 'avif' | 'gif';
const reusableFormats: Readonly<Record<string, ReusableFormat>> = {
  jpg: 'jpg',
  png: 'png',
  webp: 'webp',
  avif: 'avif',
  gif: 'gif',
};
const reusableFormat = (format: string): ReusableFormat | undefined =>
  Object.hasOwn(reusableFormats, format) ? reusableFormats[format] : undefined;

/** Worst fidelity measured by scripts/measure-reuse.ts across its fixtures for one stored-input
 * processing combination, against direct Source processing of the same request. */
export interface ReuseEvidence {
  readonly profileRevision: string;
  readonly input: ReusableFormat;
  readonly output: RenditionFormat;
  readonly geometry: ReuseGeometry;
  /** Lossy outputs: direct PSNR minus reused PSNR against the unencoded direct resize. */
  readonly psnrLossDb: number;
  /** Lossy outputs: reused minus direct 99.9th-percentile error, in 8-bit levels. */
  readonly p999IncreaseLevels: number;
  /** Lossless outputs: reused PSNR against the unencoded direct resize. */
  readonly minPsnrDb: number;
  /** Lossless outputs: reused 99.9th-percentile error, in 8-bit levels. */
  readonly maxP999Levels: number;
}

const losslessOutputs: ReadonlySet<RenditionFormat> = new Set(['png']);

/** Evidence from scripts/measure-reuse.ts (sharp 0.33.5 / libvips 8.15.3): 5120x2880 grainy and
 * smooth Sources stored at 3840x2160, 2560x1440 and 1920x1080, targets down to 1280x720. Repeat
 * the measurement when a profile, its encoder settings or the native build change.
 *
 * `sdr-hq-1` stored JPEG, PNG and WebP inputs; the measurement that added `sdr-hq-2`
 * reproduced every value. */
const measuredSdr: readonly Omit<ReuseEvidence, 'profileRevision'>[] = [
  {
    input: 'jpg',
    output: 'jpg',
    geometry: 'same-size',
    psnrLossDb: 0.04,
    p999IncreaseLevels: 0,
    minPsnrDb: 29.06,
    maxP999Levels: 53,
  },
  {
    input: 'jpg',
    output: 'png',
    geometry: 'same-size',
    psnrLossDb: Infinity,
    p999IncreaseLevels: 3,
    minPsnrDb: 50.42,
    maxP999Levels: 3,
  },
  {
    input: 'jpg',
    output: 'webp',
    geometry: 'same-size',
    psnrLossDb: 0.08,
    p999IncreaseLevels: 0,
    minPsnrDb: 29.73,
    maxP999Levels: 51,
  },
  {
    input: 'jpg',
    output: 'avif',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 32.86,
    maxP999Levels: 26,
  },
  {
    input: 'jpg',
    output: 'gif',
    geometry: 'same-size',
    psnrLossDb: 0.08,
    p999IncreaseLevels: 2,
    minPsnrDb: 26.48,
    maxP999Levels: 41,
  },
  {
    input: 'jpg',
    output: 'jpg',
    geometry: 'downscale',
    psnrLossDb: 0.69,
    p999IncreaseLevels: 4,
    minPsnrDb: 29.04,
    maxP999Levels: 53,
  },
  {
    input: 'jpg',
    output: 'png',
    geometry: 'downscale',
    psnrLossDb: Infinity,
    p999IncreaseLevels: 27,
    minPsnrDb: 36.64,
    maxP999Levels: 27,
  },
  {
    input: 'jpg',
    output: 'webp',
    geometry: 'downscale',
    psnrLossDb: 0.77,
    p999IncreaseLevels: 5,
    minPsnrDb: 29.65,
    maxP999Levels: 51,
  },
  {
    input: 'jpg',
    output: 'avif',
    geometry: 'downscale',
    psnrLossDb: 1.77,
    p999IncreaseLevels: 10,
    minPsnrDb: 31.64,
    maxP999Levels: 39,
  },
  {
    input: 'jpg',
    output: 'gif',
    geometry: 'downscale',
    psnrLossDb: 0.46,
    p999IncreaseLevels: 4,
    minPsnrDb: 26.74,
    maxP999Levels: 40,
  },
  {
    input: 'png',
    output: 'jpg',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 22.67,
    maxP999Levels: 112,
  },
  {
    input: 'png',
    output: 'png',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: Infinity,
    maxP999Levels: 0,
  },
  {
    input: 'png',
    output: 'webp',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 22.8,
    maxP999Levels: 113,
  },
  {
    input: 'png',
    output: 'avif',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 32.19,
    maxP999Levels: 26,
  },
  {
    input: 'png',
    output: 'gif',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 26.33,
    maxP999Levels: 48,
  },
  {
    input: 'png',
    output: 'jpg',
    geometry: 'downscale',
    psnrLossDb: 0.27,
    p999IncreaseLevels: 1,
    minPsnrDb: 25.59,
    maxP999Levels: 84,
  },
  {
    input: 'png',
    output: 'png',
    geometry: 'downscale',
    psnrLossDb: Infinity,
    p999IncreaseLevels: 20,
    minPsnrDb: 39.43,
    maxP999Levels: 20,
  },
  {
    input: 'png',
    output: 'webp',
    geometry: 'downscale',
    psnrLossDb: 0.25,
    p999IncreaseLevels: 1,
    minPsnrDb: 25.85,
    maxP999Levels: 83,
  },
  {
    input: 'png',
    output: 'avif',
    geometry: 'downscale',
    psnrLossDb: 0.78,
    p999IncreaseLevels: 6,
    minPsnrDb: 31.83,
    maxP999Levels: 32,
  },
  {
    input: 'png',
    output: 'gif',
    geometry: 'downscale',
    psnrLossDb: 0.23,
    p999IncreaseLevels: 4,
    minPsnrDb: 26.51,
    maxP999Levels: 43,
  },
  {
    input: 'webp',
    output: 'jpg',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 24.19,
    maxP999Levels: 100,
  },
  {
    input: 'webp',
    output: 'png',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: Infinity,
    maxP999Levels: 0,
  },
  {
    input: 'webp',
    output: 'webp',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 24.41,
    maxP999Levels: 100,
  },
  {
    input: 'webp',
    output: 'avif',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 32.22,
    maxP999Levels: 26,
  },
  {
    input: 'webp',
    output: 'gif',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 26.42,
    maxP999Levels: 44,
  },
  {
    input: 'webp',
    output: 'jpg',
    geometry: 'downscale',
    psnrLossDb: 0.71,
    p999IncreaseLevels: 6,
    minPsnrDb: 23.78,
    maxP999Levels: 106,
  },
  {
    input: 'webp',
    output: 'png',
    geometry: 'downscale',
    psnrLossDb: Infinity,
    p999IncreaseLevels: 67,
    minPsnrDb: 27.98,
    maxP999Levels: 67,
  },
  {
    input: 'webp',
    output: 'webp',
    geometry: 'downscale',
    psnrLossDb: 0.85,
    p999IncreaseLevels: 6,
    minPsnrDb: 23.97,
    maxP999Levels: 106,
  },
  {
    input: 'webp',
    output: 'avif',
    geometry: 'downscale',
    psnrLossDb: 6.18,
    p999IncreaseLevels: 55,
    minPsnrDb: 26.04,
    maxP999Levels: 80,
  },
  {
    input: 'webp',
    output: 'gif',
    geometry: 'downscale',
    psnrLossDb: 2.51,
    p999IncreaseLevels: 38,
    minPsnrDb: 24.63,
    maxP999Levels: 73,
  },
];

/** `sdr-hq-2` stored AVIF and GIF inputs. GIF dithering costs every other output, and every
 * downscale from either, more than the default gate allows. */
const measuredAvifGif: readonly Omit<ReuseEvidence, 'profileRevision'>[] = [
  {
    input: 'avif',
    output: 'jpg',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 22.67,
    maxP999Levels: 112,
  },
  {
    input: 'avif',
    output: 'png',
    geometry: 'same-size',
    psnrLossDb: Infinity,
    p999IncreaseLevels: 1,
    minPsnrDb: 52.94,
    maxP999Levels: 1,
  },
  {
    input: 'avif',
    output: 'webp',
    geometry: 'same-size',
    psnrLossDb: 0.16,
    p999IncreaseLevels: 0,
    minPsnrDb: 22.8,
    maxP999Levels: 113,
  },
  {
    input: 'avif',
    output: 'avif',
    geometry: 'same-size',
    psnrLossDb: 0,
    p999IncreaseLevels: 0,
    minPsnrDb: 32.19,
    maxP999Levels: 26,
  },
  {
    input: 'avif',
    output: 'gif',
    geometry: 'same-size',
    psnrLossDb: 0.09,
    p999IncreaseLevels: 3,
    minPsnrDb: 26.47,
    maxP999Levels: 44,
  },
  {
    input: 'avif',
    output: 'jpg',
    geometry: 'downscale',
    psnrLossDb: 0.96,
    p999IncreaseLevels: 7,
    minPsnrDb: 23.71,
    maxP999Levels: 107,
  },
  {
    input: 'avif',
    output: 'png',
    geometry: 'downscale',
    psnrLossDb: Infinity,
    p999IncreaseLevels: 67,
    minPsnrDb: 27.97,
    maxP999Levels: 67,
  },
  {
    input: 'avif',
    output: 'webp',
    geometry: 'downscale',
    psnrLossDb: 1.09,
    p999IncreaseLevels: 6,
    minPsnrDb: 23.9,
    maxP999Levels: 106,
  },
  {
    input: 'avif',
    output: 'avif',
    geometry: 'downscale',
    psnrLossDb: 6.06,
    p999IncreaseLevels: 53,
    minPsnrDb: 26.16,
    maxP999Levels: 78,
  },
  {
    input: 'avif',
    output: 'gif',
    geometry: 'downscale',
    psnrLossDb: 2.5,
    p999IncreaseLevels: 37,
    minPsnrDb: 24.64,
    maxP999Levels: 72,
  },
  {
    input: 'gif',
    output: 'jpg',
    geometry: 'same-size',
    psnrLossDb: 16.86,
    p999IncreaseLevels: 33,
    minPsnrDb: 21.85,
    maxP999Levels: 114,
  },
  {
    input: 'gif',
    output: 'png',
    geometry: 'same-size',
    psnrLossDb: Infinity,
    p999IncreaseLevels: 48,
    minPsnrDb: 26.33,
    maxP999Levels: 48,
  },
  {
    input: 'gif',
    output: 'webp',
    geometry: 'same-size',
    psnrLossDb: 14.75,
    p999IncreaseLevels: 32,
    minPsnrDb: 21.98,
    maxP999Levels: 114,
  },
  {
    input: 'gif',
    output: 'avif',
    geometry: 'same-size',
    psnrLossDb: 17.42,
    p999IncreaseLevels: 38,
    minPsnrDb: 25.87,
    maxP999Levels: 46,
  },
  {
    input: 'gif',
    output: 'gif',
    geometry: 'same-size',
    psnrLossDb: 0.06,
    p999IncreaseLevels: 1,
    minPsnrDb: 26.3,
    maxP999Levels: 48,
  },
  {
    input: 'gif',
    output: 'jpg',
    geometry: 'downscale',
    psnrLossDb: 8.37,
    p999IncreaseLevels: 16,
    minPsnrDb: 23.21,
    maxP999Levels: 107,
  },
  {
    input: 'gif',
    output: 'png',
    geometry: 'downscale',
    psnrLossDb: Infinity,
    p999IncreaseLevels: 69,
    minPsnrDb: 26.08,
    maxP999Levels: 69,
  },
  {
    input: 'gif',
    output: 'webp',
    geometry: 'downscale',
    psnrLossDb: 7.85,
    p999IncreaseLevels: 16,
    minPsnrDb: 23.36,
    maxP999Levels: 106,
  },
  {
    input: 'gif',
    output: 'avif',
    geometry: 'downscale',
    psnrLossDb: 7.68,
    p999IncreaseLevels: 53,
    minPsnrDb: 25.19,
    maxP999Levels: 78,
  },
  {
    input: 'gif',
    output: 'gif',
    geometry: 'downscale',
    psnrLossDb: 2.75,
    p999IncreaseLevels: 39,
    minPsnrDb: 24.39,
    maxP999Levels: 74,
  },
];

const reuseEvidence: readonly ReuseEvidence[] = [
  ...measuredSdr.map((item) => ({ profileRevision: sdrHq1Profile, ...item })),
  ...measuredAvifGif.map((item) => ({ profileRevision: sdrHq2Profile, ...item })),
];

const passes = (evidence: ReuseEvidence, gate: ReuseQualityGate) =>
  losslessOutputs.has(evidence.output)
    ? evidence.minPsnrDb >= gate.losslessMinPsnrDb &&
      evidence.maxP999Levels <= gate.losslessMaxP999Levels
    : evidence.psnrLossDb <= gate.lossyMaxPsnrLossDb &&
      evidence.p999IncreaseLevels <= gate.lossyMaxP999IncreaseLevels;

function reuseQualified(
  gate: ReuseQualityGate,
  combination: Pick<ReuseEvidence, 'profileRevision' | 'input' | 'output' | 'geometry'>
) {
  const measured = reuseEvidence.find(
    (item) =>
      item.profileRevision === combination.profileRevision &&
      item.input === combination.input &&
      item.output === combination.output &&
      item.geometry === combination.geometry
  );
  return measured !== undefined && passes(measured, gate);
}

const eightBit = { kind: 'single', bits: 8 } as const;

/** Opaque, 8-bit sRGB SDR pixels, as measured. */
const withinMeasuredPixels = (facts: {
  readonly range: string | null;
  readonly gamut: string | null;
  readonly alpha: string | null;
  readonly depth: MaterializedRendition['facts']['depth'] | null;
}) =>
  facts.range === 'sdr' &&
  facts.gamut === 'srgb' &&
  facts.alpha === 'opaque' &&
  facts.depth !== null &&
  sameDepth(facts.depth, eightBit);

/** The measured evidence covers static inputs and outputs with measured pixels. */
const withinEvidenceScope = (
  facts: Parameters<typeof withinMeasuredPixels>[0] & { readonly motion: string }
) => facts.motion === 'static' && withinMeasuredPixels(facts);

/** Stored facts describe only their output pixels, not the alpha operation or frame that made
 * them, so only a plan whose output facts determine its pixels can be reused: one that keeps
 * Source alpha and does not take a still from an animation. */
export const reusablePlan = (plan: ProcessingPlan) =>
  plan.alphaOperation.kind === 'keep' &&
  !(plan.motion === 'static' && plan.sourceFacts.animation !== undefined);

/** A stored input is the complete upright frame of its Source, scaled proportionally. */
function fullSourceFrame(stored: MaterializedRendition, source: SourceFacts) {
  const geometry = resolveMaterializationGeometry(
    {
      width: stored.facts.width,
      height: stored.facts.height,
      format: 'inherit',
      motion: 'inherit',
      range: 'inherit',
      gamut: 'inherit',
      depth: 'auto',
      transparency: 'inherit',
    },
    source,
    source
  );
  return geometry?.width === stored.facts.width && geometry.height === stored.facts.height;
}

function withinMeasuredDownscale(
  stored: { readonly width: number; readonly height: number },
  target: { readonly width: number; readonly height: number }
) {
  return (
    stored.width * 9 === stored.height * 16 &&
    stored.width <= 3840 &&
    target.width >= 1280 &&
    target.height >= 720 &&
    stored.width * 3 >= target.width * 4
  );
}

/** Plans processing of a full-frame target from a stored input in place of its Source, when
 * the configured gate qualifies that combination; the stored input is never enlarged. */
export function storedInputPlan(
  stored: MaterializedRendition,
  plan: ProcessingPlan,
  sourceSup: SupplementaryFacts | null,
  gate: ReuseQualityGate
): ProcessingPlan | undefined {
  if (!reusableInput(stored, plan, sourceSup)) return undefined;
  const { facts } = stored;
  const input = reusableFormat(facts.format);
  if (!input) return undefined;
  const geometry: ReuseGeometry =
    facts.width === plan.width && facts.height === plan.height ? 'same-size' : 'downscale';
  const combination = {
    profileRevision: stored.profileRevision,
    input,
    output: plan.format,
    geometry,
  };
  if (geometry === 'downscale' && !withinMeasuredDownscale(facts, plan)) return undefined;
  if (!reuseQualified(gate, combination)) return undefined;
  return { ...plan, input: stored, gamutOperation: 'keep', alphaOperation: { kind: 'keep' } };
}

function reusableInput(
  stored: MaterializedRendition,
  plan: ProcessingPlan,
  sourceSup: SupplementaryFacts | null
) {
  const { facts } = stored;
  return (
    plan.framing === 'proportional' &&
    sourceSup !== null &&
    withinMeasuredPixels(sourceSup) &&
    reusableFormat(facts.format) !== undefined &&
    facts.orientation === 1 &&
    withinEvidenceScope(facts) &&
    withinEvidenceScope(plan) &&
    facts.width >= plan.width &&
    facts.height >= plan.height &&
    fullSourceFrame(stored, plan.sourceFacts)
  );
}
