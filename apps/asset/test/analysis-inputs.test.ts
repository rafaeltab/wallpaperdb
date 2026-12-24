import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  AnalysisInputs,
  analysisInputsLayer,
  AnalysisInputStore,
} from '../src/capabilities/analysis-inputs/index.js';
import {
  SourceBytes,
  SourceFailure,
  SourceStore,
  type SourceBytesPort,
} from '../src/capabilities/sources/index.js';
import { analysisInputStoreContract, analysisNotice } from './contracts/analysis-input-store.js';
import { controlledAnalysisInputs } from './fixtures/controlled-analysis-inputs.js';
import { controlledBytes } from './fixtures/controlled-bytes.js';
import { digestOf } from './fixtures/sources-harness.js';
import { capabilityTests, drivenAdapterUnitTests } from './helpers/tags.js';

const controlled = controlledAnalysisInputs();
analysisInputStoreContract(drivenAdapterUnitTests, () => controlled);

async function harness(
  read?: SourceBytesPort['read'],
  admitting: Effect.Effect<void> = Effect.void
) {
  const store = controlledAnalysisInputs();
  const bytes = controlledBytes();
  const input = analysisNotice();
  const facts = {
    model: 'sdr-png',
    mimeType: 'image/png',
    width: 2,
    height: 2,
    byteLength: 5,
    digest: digestOf('first'),
  };
  await Effect.runPromise(
    bytes
      .put('candidate', new TextEncoder().encode('first'), facts.digest)
      .pipe(Effect.andThen(bytes.prepare('candidate', input.sourceId, input.assetId, facts)))
  );
  await store.accept(input, facts);
  const runtime = ManagedRuntime.make(
    analysisInputsLayer().pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(AnalysisInputStore, {
            admit: (request) => admitting.pipe(Effect.andThen(store.port.admit(request))),
          }),
          Layer.succeed(SourceBytes, { ...bytes, read: read ?? bytes.read }),
          Layer.succeed(SourceStore, {
            transact: () => Effect.die('unused'),
            releaseRead: (id) =>
              Effect.sync(() => {
                store.protections.delete(id);
              }),
          })
        )
      )
    )
  );
  return {
    store,
    input,
    open: (signal?: AbortSignal) =>
      runtime.runPromise(
        AnalysisInputs.use((inputs) => inputs.open('wallpaper-colors', input.analysisInputId)),
        { signal }
      ),
    inspect: () =>
      runtime.runPromise(
        AnalysisInputs.use((inputs) => inputs.inspect('wallpaper-colors', input.analysisInputId))
      ),
    [Symbol.asyncDispose]: () => runtime.dispose(),
  };
}

it(
  'streams the bound bytes and holds their protection until the transfer ends',
  capabilityTests,
  async () => {
    await using f = await harness();
    const opened = await f.open();
    if (opened.kind !== 'opened') throw new Error(`Expected bytes, got ${opened.kind}`);
    expect([...f.store.protections.values()]).toMatchObject([{ sourceId: f.input.sourceId }]);
    const chunks: Uint8Array[] = [];
    for await (const chunk of opened.bytes) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe('first');
    await expect.poll(() => f.store.protections.size).toBe(0);
  }
);

it('releases the protection of a cancelled transfer', capabilityTests, async () => {
  await using f = await harness();
  const opened = await f.open();
  if (opened.kind !== 'opened') throw new Error(`Expected bytes, got ${opened.kind}`);
  await Effect.runPromise(opened.close());
  expect(f.store.protections.size).toBe(0);
});

it('releases protection committed while its caller was leaving', capabilityTests, async () => {
  const admitting = Effect.runSync(Deferred.make<void>());
  const commit = Effect.runSync(Deferred.make<void>());
  await using f = await harness(
    undefined,
    Deferred.succeed(admitting, undefined).pipe(Effect.andThen(Deferred.await(commit)))
  );
  const caller = new AbortController();
  const opened = f.open(caller.signal).then(
    () => 'opened',
    () => 'interrupted'
  );
  await Effect.runPromise(Deferred.await(admitting));
  caller.abort();
  await Effect.runPromise(Deferred.succeed(commit, undefined));
  expect(await opened).toBe('interrupted');
  expect(f.store.protections.size).toBe(0);
});

it('checks availability without protecting any bytes', capabilityTests, async () => {
  await using f = await harness();
  expect(await f.inspect()).toMatchObject({
    kind: 'available',
    input: { sourceId: f.input.sourceId },
  });
  expect(f.store.protections.size).toBe(0);
});

it('refuses the input of a deleted Asset', capabilityTests, async () => {
  await using f = await harness();
  await f.store.deleteAsset(f.input.assetId);
  expect(await f.open()).toEqual({ kind: 'deleted' });
  expect(await f.inspect()).toEqual({ kind: 'deleted' });
});

it('reports bytes that storage lost as unavailable for good', capabilityTests, async () => {
  await using f = await harness(() =>
    Effect.fail(new SourceFailure({ operation: 'read', cause: 'gone', missing: true }))
  );
  expect(await f.open()).toEqual({ kind: 'unavailable' });
  expect(f.store.protections.size).toBe(0);
});

it('leaves a storage failure retryable and releases its protection', capabilityTests, async () => {
  await using f = await harness(() =>
    Effect.fail(new SourceFailure({ operation: 'read', cause: 'timeout', bound: 'capacity' }))
  );
  await expect(f.open()).rejects.toMatchObject({ bound: 'capacity' });
  expect(f.store.protections.size).toBe(0);
});
