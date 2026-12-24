import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it, onTestFinished } from 'vitest';
import { FirstSources, firstSourcesLayer } from '../src/capabilities/first-sources/index.js';
import { LifecycleStore, type OwnedAsset } from '../src/capabilities/lifecycle/index.js';
import { type SourceFacts, Sources } from '../src/capabilities/sources/index.js';
import { controlledBytes } from './fixtures/controlled-bytes.js';
import { controlledSources } from './fixtures/controlled-sources.js';
import { sourceOwner, sourcesHarness } from './fixtures/sources-harness.js';
import { capabilityTests } from './helpers/tags.js';

const picture: OwnedAsset = {
  id: 'asset_1',
  applicationId: 'user',
  assetType: 'picture',
  owner: sourceOwner,
};
const target = { assetId: picture.id, ownerSubject: sourceOwner.subject };
const context = { occurrence: { source: 'https://wallpaperdb/asset/authors', id: 'occurrence-1' } };
const upload = (content: string) =>
  Object.assign(
    (async function* () {
      yield new TextEncoder().encode(content);
    })(),
    { cancel: () => {} }
  );

async function firstSources(
  options: { asset?: OwnedAsset; deleted?: boolean; animation?: SourceFacts['animation'] } = {}
) {
  const asset = options.asset ?? picture;
  const stored = controlledSources({
    asset,
    sourceSetRevision: '0',
    deliveryRevision: '0',
    defaultSourceId: null,
    initialAnalysisSourceId: null,
    sources: [],
    candidates: [],
    nonterminalCandidateCount: 0,
  });
  const sources = sourcesHarness(stored.port, controlledBytes(), {
    animation: options.animation,
  });
  const runtime = ManagedRuntime.make(
    firstSourcesLayer({
      applicationId: 'user',
      assetType: 'picture',
      limits: { maxAnimationFrames: 100, maxAnimationPixels: 512 * 512 * 10 },
    }).pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(Sources, await sources.run((service) => Effect.succeed(service))),
          Layer.succeed(LifecycleStore, {
            accept: () => Effect.die('unused'),
            find: (id) => Effect.succeed(id === asset.id && !options.deleted ? asset : null),
            owned: () => Effect.die('unused'),
          })
        )
      )
    )
  );
  onTestFinished(async () => {
    await runtime.dispose();
    await sources.dispose();
  });
  return {
    stored,
    sources,
    submit: (content = 'picture', to = target) =>
      runtime.runPromise(FirstSources.use((s) => s.submit(to, upload(content), context))),
    accept: (candidateId: string, to = target) =>
      runtime.runPromise(FirstSources.use((s) => s.accept(to, candidateId, context))),
  };
}
async function submitted(stack: Awaited<ReturnType<typeof firstSources>>) {
  const outcome = await stack.submit();
  if (outcome.kind !== 'candidate') throw new Error(`Refused: ${JSON.stringify(outcome)}`);
  return outcome.candidate;
}

it('adds the first Source of a picture for its Owner', capabilityTests, async () => {
  const stack = await firstSources();
  const candidate = await submitted(stack);
  expect(candidate.status).toBe('ready');
  expect(await stack.accept(candidate.candidateId)).toMatchObject({
    kind: 'candidate',
    candidate: { status: 'accepted', sourceSetRevision: '1' },
  });
  expect(stack.stored.state.sources).toHaveLength(1);
});

it('continues the one candidate when a step is repeated', capabilityTests, async () => {
  const stack = await firstSources();
  const { candidateId } = await submitted(stack);
  expect((await submitted(stack)).candidateId).toBe(candidateId);
  const accepted = await stack.accept(candidateId);
  expect(await stack.accept(candidateId)).toEqual(accepted);
  expect(await submitted(stack)).toMatchObject({ candidateId, status: 'accepted' });
  expect(stack.stored.state.candidates).toHaveLength(1);
  expect(stack.stored.state.sources).toHaveLength(1);
});

it(
  'refuses other bytes for the same Asset without a second candidate',
  capabilityTests,
  async () => {
    const stack = await firstSources();
    const { candidateId } = await submitted(stack);
    expect(await stack.submit('another picture')).toEqual({
      kind: 'rejected',
      reason: 'byte-digest-conflict',
    });
    expect(stack.stored.state.candidates.map((candidate) => candidate.candidateId)).toEqual([
      candidateId,
    ]);
  }
);

it.each<{ name: string; options?: Parameters<typeof firstSources>[0]; to?: typeof target }>([
  { name: 'another Owner', to: { ...target, ownerSubject: 'someone-else' } },
  { name: 'an unknown Asset', to: { ...target, assetId: 'asset_unknown' } },
  { name: 'a deleted Asset', options: { deleted: true } },
  { name: 'another Asset type', options: { asset: { ...picture, assetType: 'wallpaper' } } },
  {
    name: 'an Asset of another application',
    options: { asset: { ...picture, applicationId: 'wallpaper' } },
  },
])('finds nothing for $name', capabilityTests, async ({ options, to }) => {
  const stack = await firstSources(options);
  const own = await stack.sources.prepare(
    options?.asset?.id ?? picture.id,
    'own',
    { operation: 'add' },
    '0'
  );
  expect(await stack.submit('picture', to)).toEqual({ kind: 'unavailable' });
  expect(await stack.accept(own.candidateId, to)).toEqual({ kind: 'unavailable' });
  expect(stack.stored.state).toMatchObject({ sources: [], candidates: [{ status: 'ready' }] });
});

it('refuses an Asset that already has a Source', capabilityTests, async () => {
  const stack = await firstSources();
  await stack.sources.accept(picture.id, 'own', { operation: 'add' }, '0');
  expect(await stack.submit()).toEqual({ kind: 'rejected', reason: 'source-set-conflict' });
  expect(stack.stored.state.sources).toHaveLength(1);
});

it('never accepts a candidate the Owner uploaded', capabilityTests, async () => {
  const stack = await firstSources();
  const own = await stack.sources.prepare(picture.id, 'own', { operation: 'add' }, '0');
  expect(await stack.accept(own.candidateId)).toEqual({ kind: 'unavailable' });
  expect(stack.stored.state.sources).toEqual([]);
});

it.each([
  { name: 'at the frame-work limit', frames: 10, accepted: true },
  { name: 'over the frame-work limit', frames: 11, accepted: false },
])('decides an animation $name', capabilityTests, async ({ frames, accepted }) => {
  const stack = await firstSources({
    animation: { frames, loop: 0, delaysMs: Array(frames).fill(100) },
  });
  const refused = { kind: 'rejected', reason: 'animation-limit' };
  const outcome = await stack.submit();
  if (accepted) expect(outcome).toMatchObject({ candidate: { status: 'ready' } });
  else expect(outcome).toEqual(refused);
  const [candidate] = stack.stored.state.candidates;
  const answer = await stack.accept(candidate?.candidateId ?? '');
  if (accepted) expect(answer).toMatchObject({ candidate: { status: 'accepted' } });
  else expect(answer).toEqual(refused);
  expect(stack.stored.state.sources).toHaveLength(accepted ? 1 : 0);
});
