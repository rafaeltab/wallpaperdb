import type {
  PlannedRenditionJob,
  Rendition,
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

/** The part of a generated output's validator known before processing. */
const selection = (deliveryRevision: string, job: PlannedRenditionJob, outputKey: string) =>
  [
    deliveryRevision,
    job.sourceId,
    ...(job.input ? [job.input.materializedId] : []),
    `${job.width}x${job.height}`,
    outputKey,
  ].join('.');

export const generatedValidator = (
  deliveryRevision: string,
  job: PlannedRenditionJob,
  outputKey: string,
  digest: string
) => `${selection(deliveryRevision, job, outputKey)}.${digest}`;

/** Confirms generated output the caller holds when this request would run an equal job now.
 * `*` names no output, so it cannot show that the job succeeds. */
export function confirmHeld(
  assetId: string,
  read: RenditionRead,
  decision: RenditionDecision,
  maxOutputBytes: number,
  processor: RenditionProcessorPort
): RenditionDecision {
  const known = read.knownValidators;
  if (decision.kind !== 'process' || !read.bytes || known === 'any' || !known?.length)
    return decision;
  const { plan } = decision;
  const job = plannedJob(assetId, plan, maxOutputBytes);
  const prefix = `${selection(plan.deliveryRevision, job, processor.outputKey(job))}.`;
  const validator = known.find(
    (tag) => tag.startsWith(prefix) && /^[a-f0-9]{64}$/.test(tag.slice(prefix.length))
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
}
