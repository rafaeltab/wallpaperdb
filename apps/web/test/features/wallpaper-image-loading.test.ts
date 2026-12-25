import { describe, expect, it } from 'vitest';
import {
  type DeliveryProblem,
  deliveryProblem,
  type ImageLoad,
  type ImageLoadEvent,
  imageRetryDelay,
  nextImageLoad,
  startImageLoad,
} from '@/features/wallpaper-delivery';
import { capabilityTests } from '../helpers/tags';

const documented = (name: string) =>
  `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`;

describe('Asset delivery problems', capabilityTests, () => {
  it.each([
    [503, 'metadata-pending', 'pending'],
    [503, 'processing-unavailable', 'unavailable'],
    [422, 'source-uninspectable', 'uninspectable'],
    [500, 'inspection-failed', 'failed'],
    [500, 'processing-failed', 'failed'],
    [422, 'unsupported-rendition', 'unsupported'],
    [422, 'output-limit-exceeded', 'unsupported'],
    [404, 'asset-not-found', 'missing'],
  ])('keeps HTTP %s %s distinct', (status, name, kind) => {
    expect(deliveryProblem({ status, type: documented(name) })).toMatchObject({ kind });
  });

  it.each([
    [undefined, 'unavailable'],
    [429, 'unavailable'],
    [500, 'unavailable'],
    [502, 'unavailable'],
    [404, 'missing'],
    [400, 'unsupported'],
  ])('reads HTTP %s without a problem document as %s', (status, kind) => {
    expect(deliveryProblem(status === undefined ? undefined : { status })).toMatchObject({ kind });
  });

  it('keeps how long Asset asks to wait', () => {
    expect(
      deliveryProblem({
        status: 503,
        type: documented('processing-unavailable'),
        retryAfterSeconds: 5,
      })
    ).toEqual({ kind: 'unavailable', retryAfterSeconds: 5 });
  });
});

/** The load after each image failure, answered by Asset with this problem. */
const failing = (load: ImageLoad, ...problems: (DeliveryProblem | undefined)[]) =>
  problems.reduce(
    (current, problem) =>
      nextImageLoad(nextImageLoad(current, { kind: 'errored' }), {
        kind: 'checked',
        attempt: current.attempt,
        problem,
      }),
    load
  );
const apply = (load: ImageLoad, ...events: ImageLoadEvent[]) => events.reduce(nextImageLoad, load);
const unavailable: DeliveryProblem = { kind: 'unavailable' };

describe('Wallpaper image loading', capabilityTests, () => {
  it.each(['pending', 'unsupported', 'uninspectable', 'failed'] as const)(
    'shows the original when a Rendition is %s',
    (kind) => {
      const load = failing(startImageLoad(true), { kind });
      expect(load).toMatchObject({ source: 'original', phase: 'loading', attempt: 1 });
      expect(load.trouble).toBeUndefined();
    }
  );

  it('asks for the same picture again after a temporary failure', () => {
    const waiting = failing(startImageLoad(true), unavailable);
    expect(waiting).toMatchObject({ phase: 'waiting', trouble: 'unavailable' });
    expect(imageRetryDelay(waiting)).toBe(1000);

    const retrying = apply(waiting, { kind: 'retry-due' });
    expect(retrying).toMatchObject({
      source: 'rendition',
      phase: 'loading',
      attempt: 1,
      trouble: 'unavailable',
    });
    const ready = apply(retrying, { kind: 'loaded' });
    expect(ready.phase).toBe('ready');
    expect(ready.trouble).toBeUndefined();
  });

  it('waits as long as Asset asks', () => {
    const waiting = failing(startImageLoad(true), { kind: 'unavailable', retryAfterSeconds: 5 });
    expect(imageRetryDelay(waiting)).toBe(5000);
  });

  it('stops retrying by itself, and starts over when the user asks', () => {
    let load = startImageLoad(true);
    const delays: (number | undefined)[] = [];
    for (let count = 0; count < 4; count++) {
      load = failing(load, unavailable);
      delays.push(imageRetryDelay(load));
      if (count < 3) load = apply(load, { kind: 'retry-due' });
    }
    expect(delays).toEqual([1000, 3000, 9000, undefined]);

    const asked = apply(load, { kind: 'retry-asked' });
    expect(asked.phase).toBe('loading');
    expect(imageRetryDelay(failing(asked, unavailable))).toBe(1000);
  });

  it('offers a retry while an original is not deliverable yet', () => {
    expect(failing(startImageLoad(false), { kind: 'pending' })).toMatchObject({
      phase: 'waiting',
      trouble: 'pending',
    });
  });

  it.each([
    ['missing', true],
    ['missing', false],
    ['uninspectable', false],
    ['failed', false],
    ['unsupported', false],
  ] as const)('ends when a picture is %s (Rendition: %s)', (kind, transformable) => {
    const load = failing(startImageLoad(transformable), { kind });
    expect(load).toMatchObject({ phase: 'stopped', trouble: kind });
    expect(imageRetryDelay(load)).toBeUndefined();
    expect(apply(load, { kind: 'retry-asked' })).toBe(load);
  });

  it('gives a picture that Asset does deliver one more chance', () => {
    const load = failing(startImageLoad(true), undefined);
    expect(load).toMatchObject({ source: 'rendition', phase: 'loading', attempt: 1 });
    const original = failing(load, undefined);
    expect(original).toMatchObject({ source: 'original', phase: 'loading', attempt: 2 });
    expect(failing(original, undefined, undefined)).toMatchObject({
      phase: 'stopped',
      trouble: 'undisplayable',
    });
  });

  it('gives that chance again after an outage', () => {
    let load = failing(startImageLoad(false), undefined, unavailable);
    load = failing(apply(load, { kind: 'retry-asked' }), undefined);
    expect(load).toMatchObject({ source: 'original', phase: 'loading' });
  });

  it('ignores an answer about an image it no longer shows', () => {
    const checking = apply(startImageLoad(true), { kind: 'errored' });
    const ready = apply(checking, { kind: 'loaded' });
    const late = { kind: 'checked', attempt: 0, problem: unavailable } as const;
    expect(apply(ready, late)).toBe(ready);
    const second = { ...checking, attempt: 1 };
    expect(apply(second, late)).toBe(second);
  });
});
