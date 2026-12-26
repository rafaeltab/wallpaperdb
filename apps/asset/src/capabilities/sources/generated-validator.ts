import { Effect } from 'effect';
import type {
  PlannedRenditionJob,
  Rendition,
  RenditionProcessingFacts,
  RenditionProcessorPort,
  RenditionRead,
} from './contract.js';
import type { ProcessingPlan } from './processing-plan.js';
import type { RenditionDecision } from './rendition-planning.js';

export const plannedJob = (
  assetId: string,
  plan: ProcessingPlan,
  maxOutputBytes: number
): PlannedRenditionJob => ({
  assetId,
  sourceId: plan.sourceId,
  sourceFacts: plan.sourceFacts,
  ...(plan.input ? { input: plan.input } : {}),
  path: plan.path,
  format: plan.format,
  mimeType: plan.mimeType,
  width: plan.width,
  height: plan.height,
  framing: plan.framing,
  contentWidth: plan.contentWidth,
  contentHeight: plan.contentHeight,
  ...(plan.padding !== undefined ? { padding: plan.padding } : {}),
  motion: plan.motion,
  range: plan.range,
  gamut: plan.gamut,
  depth: plan.depth,
  alpha: plan.alpha,
  gamutOperation: plan.gamutOperation,
  alphaOperation: plan.alphaOperation,
  maxOutputBytes,
});

const validatorParts = (deliveryRevision: string, job: PlannedRenditionJob) => [
  deliveryRevision,
  job.sourceId,
  ...(job.input ? [job.input.materializedId] : []),
  `${job.width}x${job.height}`,
];

/** The digest each output key last made in this process, or null once equal jobs made different
 * bytes. The least recently made are forgotten first. */
function madeOutputs(limit: number) {
  const digests = new Map<string, string | null>();
  return {
    digest: (outputKey: string) => digests.get(outputKey),
    /** Records what a job made; false when an equal job made something else before. */
    record(outputKey: string, digest: string) {
      const earlier = digests.get(outputKey);
      const repeats = earlier === undefined || earlier === digest;
      digests.delete(outputKey);
      digests.set(outputKey, repeats ? digest : null);
      const [oldest] = digests.keys();
      if (digests.size > limit && oldest !== undefined) digests.delete(oldest);
      return repeats;
    },
  };
}

/** Describes generated output and confirms the output a caller holds. */
export function generatedOutputs(
  processor: RenditionProcessorPort,
  maxOutputBytes: number,
  remembered: number
) {
  const made = madeOutputs(remembered);
  return {
    /** Describes what a job made. The validator names the actual bytes, after the key of the job
     * when equal jobs repeat them. */
    describe: Effect.fnUntraced(function* (
      deliveryRevision: string,
      job: PlannedRenditionJob,
      facts: RenditionProcessingFacts
    ) {
      const outputKey = processor.outputKey(job);
      if (outputKey !== undefined && !made.record(outputKey, facts.digest))
        yield* Effect.logWarning('Equal rendition jobs made different output', {
          sourceId: job.sourceId,
          path: job.path,
          format: job.format,
        });
      const validator = [
        ...validatorParts(deliveryRevision, job),
        ...(outputKey === undefined ? [] : [outputKey]),
        facts.digest,
      ].join('.');
      return {
        sourceId: job.sourceId,
        ...(job.input ? { materializedId: job.input.materializedId } : {}),
        validator,
        mimeType: facts.mimeType,
        extension: facts.format,
        byteLength: facts.byteLength,
        facts,
      } satisfies Rendition;
    }),
    /** Confirms generated output the caller holds when this request would make the same bytes now,
     * which takes an equal job whose output repeats. Its digest must be the one this process made,
     * if it made any. `*` names no output, so it cannot show that the job succeeds. */
    confirmHeld(
      assetId: string,
      read: RenditionRead,
      decision: RenditionDecision
    ): RenditionDecision {
      const known = read.knownValidators;
      if (decision.kind !== 'process' || !read.bytes || known === 'any' || !known?.length)
        return decision;
      const { plan } = decision;
      const job = plannedJob(assetId, plan, maxOutputBytes);
      const outputKey = processor.outputKey(job);
      if (outputKey === undefined) return decision;
      const digest = made.digest(outputKey);
      if (digest === null) return decision;
      const prefix = `${[...validatorParts(plan.deliveryRevision, job), outputKey].join('.')}.`;
      const validator = known.find(
        (tag) =>
          tag.startsWith(prefix) &&
          (digest === undefined
            ? /^[a-f0-9]{64}$/.test(tag.slice(prefix.length))
            : tag.slice(prefix.length) === digest)
      );
      if (validator === undefined) return decision;
      const rendition: Rendition = {
        sourceId: plan.sourceId,
        ...(plan.input ? { materializedId: plan.input.materializedId } : {}),
        validator,
        mimeType: plan.mimeType,
        extension: plan.format,
      };
      return { kind: 'not-modified', rendition };
    },
  };
}
