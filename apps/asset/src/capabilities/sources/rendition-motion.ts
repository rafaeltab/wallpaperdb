import type {
  RenditionLimits,
  RenditionMotion,
  RenditionRequest,
  SourceFacts,
} from './contract.js';
import { animated, type Format } from './proportional-geometry.js';

export type Animation = NonNullable<SourceFacts['animation']>;

/** The timing of an animated Source the native path decodes: an upright animated WebP with a
 * delay for every frame. Static Sources have none. */
export function sourceAnimation(facts: SourceFacts): Animation | undefined {
  const animation = facts.animation;
  if (!animation || animation.frames < 2 || facts.mimeType !== 'image/webp') return undefined;
  if ((facts.orientation ?? 1) !== 1 || animation.delaysMs.length !== animation.frames)
    return undefined;
  return animation;
}

/** The motion a request resolves to: `inherit` follows the Source, `preserve` the reference. */
export function requestedMotion(
  motion: RenditionRequest['motion'],
  source: RenditionMotion,
  reference: RenditionMotion
): RenditionMotion {
  if (motion === 'inherit') return source;
  return motion === 'preserve' ? reference : motion;
}

export const motionOf = (facts: SourceFacts): RenditionMotion =>
  animated(facts) ? 'animated' : 'static';

export type AnimationLimits = Pick<RenditionLimits, 'maxAnimationFrames' | 'maxAnimationPixels'>;

/** Whether animated output of the Source stays within the measured frame work. */
export function animationWithinLimits(
  facts: {
    readonly width: number;
    readonly height: number;
    readonly animation?: { readonly frames: number };
  },
  limits: AnimationLimits
) {
  const frames = facts.animation?.frames ?? 1;
  return (
    frames <= limits.maxAnimationFrames &&
    frames * facts.width * facts.height <= limits.maxAnimationPixels
  );
}

/** The largest frame delay, in milliseconds, each animation encoder writes unchanged: GIF
 * stores 16-bit centiseconds and WebP 24-bit milliseconds. */
const maxDelayMs: Readonly<Partial<Record<Format, number>>> = { gif: 655350, webp: 16777215 };

/** The native GIF encoder rounds delays to centiseconds and the native WebP encoder rewrites
 * delays of at most 10 ms to 100 ms, so only other delays keep their timing. */
function delayEncodable(format: Format, delayMs: number) {
  const max = maxDelayMs[format];
  if (max === undefined || delayMs > max) return false;
  return format === 'gif' ? delayMs % 10 === 0 : delayMs > 10;
}

/** Whether the output encoder writes every frame delay of the animation unchanged. Native AVIF
 * output has no animation. */
export const animationEncodable = (format: Format, animation: Animation) =>
  animation.delaysMs.every((delay) => delayEncodable(format, delay));

/** Whether an encoded animation shows the same frames for the same time, with the same loop
 * count, as its Source. Encoders merge identical consecutive frames into one frame lasting
 * their combined delay: every output frame ends where a Source frame ends, and both last as
 * long. */
export function timelinePreserved(source: Animation, output: Animation) {
  if (output.loop !== source.loop || output.frames !== output.delaysMs.length) return false;
  let next = 0;
  let sourceEnd = 0;
  let outputEnd = 0;
  for (const delay of output.delaysMs) {
    outputEnd += delay;
    do {
      if (next >= source.delaysMs.length) return false;
      sourceEnd += source.delaysMs[next++] ?? 0;
    } while (sourceEnd < outputEnd);
    if (sourceEnd !== outputEnd) return false;
  }
  return output.frames > 0 && sourceEnd === source.delaysMs.reduce((sum, d) => sum + d, 0);
}
