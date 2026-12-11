import type { RenditionProcessingFacts } from './contract.js';
import { alphaPreserved, animated, sameDepth } from './proportional-geometry.js';
import { timelinePreserved } from './rendition-motion.js';
import type { ProcessingPlan } from './rendition-planning.js';

function processingGeometryMatches(
  facts: RenditionProcessingFacts,
  plan: ProcessingPlan,
  maxOutputBytes: number
) {
  return (
    facts.width === plan.width &&
    facts.height === plan.height &&
    facts.format === plan.format &&
    facts.mimeType === plan.mimeType &&
    facts.orientation === 1 &&
    facts.byteLength <= maxOutputBytes
  );
}
/** Cropping or taking the first frame of an animation keeps only part of the Source pixels. */
const partialPixels = (plan: ProcessingPlan) =>
  plan.framing === 'cover' || (plan.motion === 'static' && animated(plan.sourceFacts));
function processingAlphaMatches(facts: RenditionProcessingFacts, plan: ProcessingPlan) {
  if (facts.alpha === null) return false;
  // Thresholding or partial pixels may leave no transparent pixel, never fractional GIF alpha.
  if (plan.alphaOperation.kind === 'threshold' && facts.alpha === 'fractional') return false;
  if (plan.alphaOperation.kind === 'threshold' || partialPixels(plan))
    return plan.alpha !== 'opaque' || facts.alpha === 'opaque';
  return alphaPreserved(facts.alpha, plan.alpha);
}
function processingMotionMatches(facts: RenditionProcessingFacts, plan: ProcessingPlan) {
  if (facts.motion !== plan.motion) return false;
  if (plan.motion === 'static') return facts.animation === undefined;
  const source = plan.sourceFacts.animation;
  return !!source && !!facts.animation && timelinePreserved(source, facts.animation);
}
function processingColorMatches(facts: RenditionProcessingFacts, plan: ProcessingPlan) {
  return (
    processingMotionMatches(facts, plan) &&
    facts.range === plan.range &&
    facts.gamut === plan.gamut &&
    facts.depth !== null &&
    sameDepth(facts.depth, plan.depth) &&
    processingAlphaMatches(facts, plan)
  );
}
/** Whether actual output facts deliver a processing plan: the single rule for fresh output and
 * stored Materialized output alike. */
export function processingFactsMatch(
  facts: RenditionProcessingFacts,
  plan: ProcessingPlan,
  maxOutputBytes: number
) {
  return (
    processingGeometryMatches(facts, plan, maxOutputBytes) && processingColorMatches(facts, plan)
  );
}
/** Encoders merge identical consecutive frames, so frames that are or become identical encode
 * as one still and leave no animation timeline to deliver. */
export const animationCollapsed = (
  facts: RenditionProcessingFacts,
  plan: ProcessingPlan,
  maxOutputBytes: number
) =>
  plan.motion === 'animated' &&
  facts.motion === 'static' &&
  processingFactsMatch(facts, { ...plan, motion: 'static' }, maxOutputBytes);
