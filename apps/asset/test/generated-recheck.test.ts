import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { SourceFailure, type SourceState } from '../src/capabilities/sources/index.js';
import { controlledRenditionProcessor } from './fixtures/controlled-sources.js';
import { asset, harness, jpeg, sdrSrgb, stored } from './fixtures/materialized-reuse.js';
import { capabilityTests } from './helpers/tags.js';

type State = Parameters<typeof harness>[0];
type Options = NonNullable<Parameters<typeof harness>[1]>;
const source = jpeg('d');
const webp = { w: '480', format: 'webp', range: 'sdr', gamut: 'srgb', transparency: 'coerce' };

async function using<A>(
  state: State,
  options: Options,
  use: (h: ReturnType<typeof harness>) => Promise<A>
) {
  const h = harness(state, options);
  try {
    return await use(h);
  } finally {
    await h.runtime.dispose();
  }
}

/** The validator of output this service generated and delivered. */
const delivered = (state: State, options: Options = {}, query: Record<string, unknown> = webp) =>
  using(state, options, async (h) => {
    const outcome = await h.deliver(query, { bytes: true });
    if (outcome.kind !== 'rendition' || !outcome.body || !outcome.rendition.validator)
      throw new Error(`Expected generated output, got ${outcome.kind}`);
    await Effect.runPromise(outcome.body.close());
    expect(h.jobs).toHaveLength(1);
    return outcome.rendition.validator;
  });

const recheck = (
  state: State,
  knownValidators: 'any' | readonly string[],
  options: Options = {},
  query: Record<string, unknown> = webp
) =>
  using(state, options, async (h) => {
    const outcome = await h.deliver(query, { bytes: true, knownValidators });
    if (outcome.kind === 'rendition' && outcome.body) await Effect.runPromise(outcome.body.close());
    return { outcome, jobs: h.jobs.length, reads: h.sourceReads.length + h.storedReads.length, h };
  });

describe('rechecking generated output', capabilityTests, () => {
  const state = asset([source], []);

  it('confirms held output without processing, reading bytes or reserving a read', async () => {
    const validator = await delivered(state);
    const { outcome, jobs, reads, h } = await recheck(state, ['other', validator, '7.d']);
    expect(outcome).toEqual({
      kind: 'not-modified',
      rendition: { sourceId: 'd', validator, mimeType: 'image/webp', extension: 'webp' },
    });
    expect({ jobs, reads, reserved: h.reserved }).toEqual({ jobs: 0, reads: 0, reserved: 0 });
  });

  it('confirms output of an equal processor in another process', async () => {
    const validator = await delivered(state, { processorRevision: 'build-1' });
    const { outcome } = await recheck(state, [validator], { processorRevision: 'build-1' });
    expect(outcome).toMatchObject({ kind: 'not-modified', rendition: { validator } });
  });

  it('confirms output made from the stored input it would use now', async () => {
    const input = asset([source], [stored('a', source, 1920, 1080)]);
    const query = { ...webp, w: '1920' };
    const validator = await delivered(input, {}, query);
    const { outcome, jobs, reads } = await recheck(input, [validator], {}, query);
    expect(outcome).toMatchObject({
      kind: 'not-modified',
      rendition: { validator, materializedId: 'a'.repeat(64) },
    });
    expect({ jobs, reads }).toEqual({ jobs: 0, reads: 0 });
  });

  it('refuses a digest other than the one it made', async () => {
    await using(state, {}, async (h) => {
      const made = await h.deliver(webp, { bytes: true });
      if (made.kind !== 'rendition' || !made.rendition.validator)
        throw new Error('Expected output');
      const { validator } = made.rendition;
      const invented = `${validator.slice(0, -64)}${'0'.repeat(64)}`;
      expect(await h.deliver(webp, { bytes: true, knownValidators: [invented] })).toMatchObject({
        kind: 'rendition',
        rendition: { validator },
      });
      expect(h.jobs).toHaveLength(2);
      expect(
        await h.deliver(webp, { bytes: true, knownValidators: [invented, validator] })
      ).toMatchObject({ kind: 'not-modified', rendition: { validator } });
      expect(h.jobs).toHaveLength(2);
    });
  });

  it('stops confirming output once equal jobs made different bytes', async () => {
    let digest = 'a'.repeat(64);
    const made = controlledRenditionProcessor();
    const changing: Options = {
      rememberedOutputs: 1,
      processing: (job) =>
        made
          .process(job)
          .pipe(
            Effect.map((result) =>
              result.kind === 'processed'
                ? { ...result, facts: { ...result.facts, digest } }
                : result
            )
          ),
    };
    await using(state, changing, async (h) => {
      const next = async (knownValidators: readonly string[] = []) => {
        const outcome = await h.deliver(webp, { bytes: true, knownValidators });
        if (outcome.kind !== 'rendition' && outcome.kind !== 'not-modified')
          throw new Error(`Expected output, got ${outcome.kind}`);
        return { kind: outcome.kind, validator: outcome.rendition.validator ?? '' };
      };
      const first = await next();
      expect((await next([first.validator])).kind).toBe('not-modified');
      expect(h.jobs).toHaveLength(1);
      digest = 'b'.repeat(64);
      const second = await next();
      expect(second.validator).not.toBe(first.validator);
      // This kind of output is now compared each time, however much is made in between.
      expect(second.validator.split('.')).toHaveLength(4);
      await h.deliver({ ...webp, w: '640' }, { bytes: true });
      expect((await next([first.validator])).kind).toBe('rendition');
      expect((await next([second.validator])).kind).toBe('not-modified');
      expect(h.jobs).toHaveLength(5);
    });
  });

  it('relies on the output key for output it no longer remembers', async () => {
    await using(state, { rememberedOutputs: 1 }, async (h) => {
      const made = await h.deliver(webp, { bytes: true });
      if (made.kind !== 'rendition' || !made.rendition.validator)
        throw new Error('Expected output');
      const other = `${made.rendition.validator.slice(0, -64)}${'0'.repeat(64)}`;
      const recheck = () => h.deliver(webp, { bytes: true, knownValidators: [other] });
      expect((await recheck()).kind).toBe('rendition');
      await h.deliver({ ...webp, w: '640' }, { bytes: true });
      expect((await recheck()).kind).toBe('not-modified');
    });
  });

  it('processes output that may not repeat and compares its bytes', async () => {
    const validator = await delivered(state, { repeats: false });
    expect(validator).toMatch(/^7\.d\.480x270\.[a-f0-9]{64}$/);
    const other = `${validator.slice(0, -64)}${'0'.repeat(64)}`;
    expect(await recheck(state, [validator], { repeats: false })).toMatchObject({
      outcome: { kind: 'not-modified', rendition: { validator } },
      jobs: 1,
    });
    expect(await recheck(state, [other], { repeats: false })).toMatchObject({
      outcome: { kind: 'rendition', rendition: { validator } },
      jobs: 1,
    });
  });

  it('delivers what each build makes while a client alternates between two', async () => {
    const builds = ['old', 'new'].map((name) => ({ processorRevision: name }));
    let held = await delivered(state, builds[0]);
    for (const build of [builds[1], builds[0], builds[1]]) {
      const { outcome, jobs } = await recheck(state, [held], build);
      expect({ kind: outcome.kind, jobs }).toEqual({ kind: 'rendition', jobs: 1 });
      if (outcome.kind !== 'rendition') return;
      held = outcome.rendition.validator ?? '';
      expect((await recheck(state, [held], build)).outcome.kind).toBe('not-modified');
    }
  });

  const replaced = jpeg('replacement');
  const changedBytes = { ...source, facts: { ...source.facts, digest: 'e'.repeat(64) } };
  const changes: readonly (readonly [string, State, Options, Record<string, unknown>])[] = [
    ['its Source was replaced', asset([replaced], []), {}, webp],
    ['its Source bytes differ', asset([changedBytes], []), {}, webp],
    ['the delivery revision moved', { ...state, deliveryRevision: '8' }, {}, webp],
    ['another Source is selected', asset([source, jpeg('s', 960, 540)], []), {}, webp],
    ['another width is requested', state, {}, { ...webp, w: '481' }],
    ['another format is requested', state, {}, { ...webp, format: 'png' }],
    ['another framing is requested', state, {}, { ...webp, h: '270', w: '300', fit: 'cover' }],
    ['another build processes it', state, { processorRevision: 'processor-2' }, webp],
    ['the output limit moved', state, { maxOutputBytes: 1000 }, webp],
    [
      'the Source gamut was corrected',
      asset([source], [], 'd', {
        d: { status: 'inspected', facts: { ...sdrSrgb, gamut: 'p3' } },
      }),
      {},
      webp,
    ],
  ];
  it.each(changes)('processes again when %s', async (_name, next, options, query) => {
    const validator = await delivered(state);
    const { outcome, jobs } = await recheck(next, [validator], options, query);
    expect(outcome.kind).toBe('rendition');
    expect(jobs).toBe(1);
  });

  it('processes again when a stored input appears or changes', async () => {
    const query = { ...webp, w: '1920' };
    const first = asset([source], [stored('a', source, 1920, 1080)]);
    const second = asset([source], [stored('b', source, 1920, 1080)]);
    const fromSource = await delivered(state, {}, query);
    const fromFirst = await delivered(first, {}, query);
    expect((await recheck(first, [fromSource], {}, query)).outcome.kind).toBe('rendition');
    expect((await recheck(second, [fromFirst], {}, query)).outcome.kind).toBe('rendition');
    expect((await recheck(state, [fromFirst], {}, query)).outcome.kind).toBe('rendition');
  });

  it('delivers stored output instead of confirming generated output it replaces', async () => {
    const validator = await delivered(state);
    const full = asset(
      [source],
      [stored('a', source, 480, 270, { format: 'webp', mimeType: 'image/webp' })]
    );
    const { outcome, jobs } = await recheck(full, [validator]);
    expect(outcome).toMatchObject({
      kind: 'rendition',
      rendition: { materializedId: 'a'.repeat(64) },
    });
    expect(jobs).toBe(0);
  });

  it('refuses a request that no longer succeeds whatever the caller holds', async () => {
    const validator = await delivered(state);
    const gone: SourceState = { ...state, sources: [], defaultSourceId: null };
    const small = asset([jpeg('d', 320, 180)], []);
    const uninspected = asset([source], [], 'd', { d: { status: 'pending', facts: null } });
    expect((await recheck(gone, [validator])).outcome.kind).toBe('unavailable');
    expect((await recheck(small, [validator])).outcome.kind).toBe('unsupported');
    expect((await recheck(uninspected, [validator])).outcome.kind).toBe('metadata-pending');
  });

  it('processes for * because it does not show that this output can be made', async () => {
    expect(await recheck(state, 'any')).toMatchObject({
      outcome: { kind: 'not-modified' },
      jobs: 1,
    });
    const failing = {
      processing: () => Effect.fail(new SourceFailure({ operation: 'resize', cause: 'broken' })),
    };
    await using(state, failing, async (h) => {
      const failure = await h.failure(webp, { bytes: true, knownValidators: 'any' });
      expect(failure.operation).toBe('resize');
    });
  });

  it('processes for validators of the earlier format and malformed ones', async () => {
    const validator = await delivered(state);
    const digest = validator.slice(-64);
    const planned = validator.slice(0, -64);
    for (const tag of [
      `7.d.480x270.${digest}`,
      planned,
      `${planned}${digest}0`,
      `${planned}${digest.toUpperCase()}`,
      `${planned}"\r\n`,
      validator.slice(2),
      '',
    ])
      expect(await recheck(state, [tag])).toMatchObject({
        outcome: { kind: 'rendition' },
        jobs: 1,
      });
  });

  it('gives HEAD no validator and no processing', async () => {
    const validator = await delivered(state);
    await using(state, {}, async (h) => {
      const outcome = await h.deliver(webp, { bytes: false, knownValidators: [validator] });
      expect(outcome).toEqual({
        kind: 'rendition',
        rendition: { sourceId: 'd', mimeType: 'image/webp', extension: 'webp' },
      });
      expect(h.jobs).toEqual([]);
    });
  });
});
