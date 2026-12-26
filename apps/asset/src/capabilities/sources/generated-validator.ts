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

const kindOf = (job: PlannedRenditionJob) => `${job.path}/${job.format}/${job.motion}`;

/** Remembers what equal jobs made, forgetting the least recent first. Once two differ, their whole
 * kind of output is distrusted, which takes no room to remember. */
function madeOutputs(limit: number) {
  const digests = new Map<string, string>();
  const distrusted = new Set<string>();
  return {
    trusts: (job: PlannedRenditionJob) => !distrusted.has(kindOf(job)),
    digest: (outputKey: string) => digests.get(outputKey),
    /** False when an equal job made something else before. */
    record(job: PlannedRenditionJob, outputKey: string, digest: string) {
      const earlier = digests.get(outputKey);
      digests.delete(outputKey);
      digests.set(outputKey, digest);
      const [oldest] = digests.keys();
      if (digests.size > limit && oldest !== undefined) digests.delete(oldest);
      if (earlier === undefined || earlier === digest) return true;
      distrusted.add(kindOf(job));
      return false;
    },
  };
}

export function generatedOutputs(
  processor: RenditionProcessorPort,
  maxOutputBytes: number,
  remembered: number
) {
  const made = madeOutputs(remembered);
  const keyOf = (job: PlannedRenditionJob) =>
    made.trusts(job) ? processor.outputKey(job) : undefined;
  return {
    /** Describes what a job made. The validator names the actual bytes, after the key of the job
     * when equal jobs repeat them. */
    describe: Effect.fnUntraced(function* (
      deliveryRevision: string,
      job: PlannedRenditionJob,
      facts: RenditionProcessingFacts
    ) {
      let outputKey = keyOf(job);
      if (outputKey !== undefined && !made.record(job, outputKey, facts.digest)) {
        outputKey = undefined;
        yield* Effect.logWarning('Equal rendition jobs made different output', {
          sourceId: job.sourceId,
          path: job.path,
          format: job.format,
          motion: job.motion,
        });
      }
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
      const outputKey = keyOf(job);
      if (outputKey === undefined) return decision;
      const digest = made.digest(outputKey);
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
