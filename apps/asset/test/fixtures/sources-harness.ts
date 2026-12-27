import { createHash, randomUUID } from 'node:crypto';
import { Effect, Layer, ManagedRuntime } from 'effect';
import {
  defaultRenditionQualification,
  initialSourcePolicies,
  MandatoryInspection,
  SourceBytes,
  Sources,
  sourcesLayer,
  SourceStore,
  type RenditionLimits,
  RenditionProcessor,
  type RenditionQualification,
  type SourceBytesPort,
  type SourceFacts,
  type SourceStorePort,
} from '../../src/capabilities/sources/index.js';
import { unusedMaterializedBytesLayer, unusedPictureCropLayer } from './controlled-sources.js';

export const sourceOwner = { namespace: 'clerk', subject: 'owner' };

/** Drives real Source decisions over the given ports; inspection trusts every upload and reports
 * `animation` for each, and renditions are planned but never processed. */
export function sourcesHarness(
  store: SourceStorePort,
  bytes: SourceBytesPort,
  support: {
    readonly renditionLimits?: Partial<RenditionLimits>;
    readonly qualification?: RenditionQualification;
    readonly animation?: SourceFacts['animation'];
  } = {}
) {
  const digests = new Map<string, { byteLength: number; digest: string }>();
  const recording: SourceBytesPort = {
    ...bytes,
    put: (id, content, digest) => {
      digests.set(id, { byteLength: content.byteLength, digest });
      return bytes.put(id, content, digest);
    },
  };
  const runtime = ManagedRuntime.make(
    sourcesLayer({
      revision: 'revision-1',
      types: initialSourcePolicies,
      renditionLimits: support.renditionLimits,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SourceStore, store),
          Layer.succeed(SourceBytes, recording),
          Layer.succeed(RenditionProcessor, {
            outputKey: () => 'unused',
            qualification: support.qualification ?? defaultRenditionQualification,
            process: () => Effect.die('unused'),
            forAsset: () => Effect.die('unused'),
          }),
          unusedMaterializedBytesLayer,
          unusedPictureCropLayer,
          Layer.succeed(MandatoryInspection, {
            inspect: (id, policy) => {
              const square = policy.admission.squareSize;
              return Effect.succeed({
                kind: 'verified',
                facts: {
                  model: square ? 'sdr-webp' : 'sdr-png',
                  mimeType: square ? 'image/webp' : 'image/png',
                  width: square ?? 1920,
                  height: square ?? 1080,
                  ...(support.animation ? { animation: support.animation } : {}),
                  ...(digests.get(id) ?? { byteLength: 0, digest: '' }),
                },
              });
            },
          })
        )
      )
    )
  );
  const run = <A>(use: (sources: Sources['Service']) => Effect.Effect<A, unknown>) =>
    runtime.runPromise(Sources.use(use));
  const prepare = async (
    assetId: string,
    content: string,
    intent: { operation: 'add' | 'replace-one' | 'replace-set'; targetSourceId?: string },
    revision: string
  ) => {
    const created = await run((s) =>
      s.create(sourceOwner, assetId, {
        ...intent,
        idempotencyKey: randomUUID(),
        expectedSourceSetRevision: revision,
      })
    );
    if (created.kind !== 'candidate') throw new Error(`Candidate refused: ${created.kind}`);
    const { candidateId } = created.candidate;
    const upload = Object.assign(
      (async function* () {
        yield new TextEncoder().encode(content);
      })(),
      { cancel: () => {} }
    );
    await run((s) => s.upload(sourceOwner, assetId, candidateId, upload));
    return {
      candidateId,
      accept: () =>
        run((s) =>
          s.accept(sourceOwner, assetId, candidateId, {
            ...intent,
            expectedSourceSetRevision: revision,
          })
        ),
    };
  };
  return {
    run,
    prepare,
    /** Prepares and accepts one Source, returning its identity. */
    accept: async (...input: Parameters<typeof prepare>) => {
      const outcome = await (await prepare(...input)).accept();
      if (outcome.kind !== 'candidate' || outcome.candidate.status !== 'accepted')
        throw new Error(`Source not accepted: ${JSON.stringify(outcome)}`);
      return outcome.candidate.sourceId;
    },
    dispose: () => runtime.dispose(),
  };
}
export const digestOf = (content: string) => createHash('sha256').update(content).digest('hex');
