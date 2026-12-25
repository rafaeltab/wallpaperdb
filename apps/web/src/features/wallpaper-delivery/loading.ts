import type { DeliveryProblem } from './problem';

/** Seconds before each retry that nobody asked for. Asset can ask for a longer wait. */
const automaticRetries = [1, 3, 9];

/** One picture's way to the screen. It starts with a Rendition when Asset can make one. */
export interface ImageLoad {
  readonly source: 'rendition' | 'original';
  readonly phase: 'loading' | 'checking' | 'waiting' | 'stopped' | 'ready';
  /** Changes when the picture needs a new image element. */
  readonly attempt: number;
  readonly retries: number;
  /** Asset delivered these bytes after the browser had failed to show them. */
  readonly redelivered: boolean;
  /** Stays while a retry runs, so its message doesn't flicker. */
  readonly trouble?: 'unavailable' | 'missing' | 'undeliverable';
  readonly retryAfterSeconds?: number;
}

export type ImageLoadEvent =
  | { readonly kind: 'loaded' | 'errored' | 'retry-due' | 'retry-asked' }
  | {
      /** What Asset answers to the request behind a failed image. */
      readonly kind: 'checked';
      readonly attempt: number;
      readonly problem: DeliveryProblem | undefined;
    };

export const startImageLoad = (transformable: boolean): ImageLoad => ({
  source: transformable ? 'rendition' : 'original',
  phase: 'loading',
  attempt: 0,
  retries: 0,
  redelivered: false,
});

const again = (load: ImageLoad): ImageLoad => ({
  ...load,
  phase: 'loading',
  attempt: load.attempt + 1,
});

function afterCheck(load: ImageLoad, problem: DeliveryProblem | undefined): ImageLoad {
  if (!problem && !load.redelivered) return again({ ...load, redelivered: true });
  if (problem?.kind === 'missing') return { ...load, phase: 'stopped', trouble: 'missing' };
  if (
    problem?.kind === 'unavailable' ||
    (problem?.kind === 'pending' && load.source === 'original')
  )
    return {
      ...load,
      phase: 'waiting',
      trouble: 'unavailable',
      retryAfterSeconds: problem.retryAfterSeconds,
    };
  return load.source === 'rendition'
    ? again({ ...load, source: 'original', redelivered: false })
    : { ...load, phase: 'stopped', trouble: 'undeliverable' };
}

export function nextImageLoad(load: ImageLoad, event: ImageLoadEvent): ImageLoad {
  switch (event.kind) {
    case 'loaded':
      return { ...load, phase: 'ready', retries: 0, redelivered: false, trouble: undefined };
    case 'errored':
      return { ...load, phase: 'checking' };
    case 'checked':
      return load.phase === 'checking' && event.attempt === load.attempt
        ? afterCheck(load, event.problem)
        : load;
    case 'retry-due':
      return load.phase === 'waiting' ? again({ ...load, retries: load.retries + 1 }) : load;
    case 'retry-asked':
      return load.phase === 'waiting' ? again({ ...load, retries: 0 }) : load;
  }
}

/** Milliseconds until the picture is asked for again by itself, or undefined to wait for the user. */
export function imageRetryDelay(load: ImageLoad): number | undefined {
  const planned = automaticRetries[load.retries];
  if (load.phase !== 'waiting' || planned === undefined) return undefined;
  return Math.max(planned, load.retryAfterSeconds ?? 0) * 1000;
}
