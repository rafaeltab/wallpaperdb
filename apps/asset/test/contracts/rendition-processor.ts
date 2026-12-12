import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  SourceFailure,
  type AcceptedSource,
  type RenditionProcessingJob,
  type RenditionProcessorPort,
  type RenditionRequest,
  type SupplementaryFacts,
} from '../../src/capabilities/sources/index.js';

export interface RenditionProcessorContractParticipant {
  readonly port: RenditionProcessorPort;
  readonly sampleSource: AcceptedSource;
  readonly sampleSupplementary: SupplementaryFacts;
  readonly close: () => Promise<void>;
}

/** Shared port contract verifying qualification <-> process parity across production and controlled adapters. */
export function renditionProcessorContract(
  tags: { tags: string[] },
  setup: () => Promise<RenditionProcessorContractParticipant>
) {
  describe('RenditionProcessor port contract', tags, () => {
    it('qualifies static same-format SDR resize and processes matching jobs with truthful facts', async () => {
      const env = await setup();
      try {
        const targetWidth = Math.max(1, Math.floor(env.sampleSource.facts.width / 2));
        const targetHeight = Math.max(1, Math.floor(env.sampleSource.facts.height / 2));
        const qualified = env.port.qualification.qualify({
          source: env.sampleSource,
          supplementary: env.sampleSupplementary,
          target: {
            width: targetWidth,
            height: targetHeight,
            exactGeometry: false,
            format: 'jpg',
            mimeType: 'image/jpeg',
            motion: 'static',
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'exact', depth: { kind: 'single', bits: 8 } },
            transparency: { kind: 'preserve-alpha', alpha: 'opaque' },
          },
        });
        expect(qualified).toMatchObject({
          path: 'sdr-resize',
          format: 'jpg',
          mimeType: 'image/jpeg',
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'opaque',
        });
        if (!qualified) throw new Error('Expected qualified path');

        const job: RenditionProcessingJob = {
          assetId: 'asset_contract',
          sourceId: env.sampleSource.sourceId,
          sourceFacts: env.sampleSource.facts,
          path: qualified.path,
          format: qualified.format,
          mimeType: qualified.mimeType,
          width: targetWidth,
          height: targetHeight,
          motion: qualified.motion,
          range: qualified.range,
          gamut: qualified.gamut,
          depth: qualified.depth,
          alpha: qualified.alpha,
          maxOutputBytes: 64 * 1024 * 1024,
          readExpiresAt: Date.now() + 60000,
        };
        const result = await Effect.runPromise(env.port.process(job));
        expect(result.kind).toBe('processed');
        if (result.kind !== 'processed') throw new Error('Expected processed');
        expect(result.facts).toMatchObject({
          width: targetWidth,
          height: targetHeight,
          format: 'jpg',
          mimeType: 'image/jpeg',
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'opaque',
          orientation: 1,
        });
        await Effect.runPromise(result.close());
      } finally {
        await env.close();
      }
    });

    it('declines unqualified paths in both qualification and process (including cross-format mismatch)', async () => {
      const env = await setup();
      try {
        const targetWidth = Math.max(1, Math.floor(env.sampleSource.facts.width / 2));
        const targetHeight = Math.max(1, Math.floor(env.sampleSource.facts.height / 2));
        expect(
          env.port.qualification.qualify({
            source: env.sampleSource,
            supplementary: env.sampleSupplementary,
            target: {
              width: targetWidth,
              height: targetHeight,
              exactGeometry: false,
              format: 'webp',
              mimeType: 'image/webp',
              motion: 'static',
              range: 'sdr',
              gamut: 'srgb',
              depth: { kind: 'auto' },
              transparency: { kind: 'preserve-alpha', alpha: 'opaque' },
            },
          })
        ).toBeUndefined();

        for (const badJob of [
          {
            assetId: 'asset_contract',
            sourceId: env.sampleSource.sourceId,
            sourceFacts: env.sampleSource.facts,
            path: 'sdr-resize' as const,
            format: 'webp' as const,
            mimeType: 'image/webp',
            width: targetWidth,
            height: targetHeight,
            motion: 'static' as const,
            range: 'sdr' as const,
            gamut: 'srgb' as const,
            depth: { kind: 'single' as const, bits: 8 },
            alpha: 'opaque' as const,
            maxOutputBytes: 64 * 1024 * 1024,
            readExpiresAt: Date.now() + 60000,
          },
          {
            assetId: 'asset_contract',
            sourceId: env.sampleSource.sourceId,
            sourceFacts: env.sampleSource.facts,
            path: 'hdr-to-sdr' as const,
            format: 'jpg' as const,
            mimeType: 'image/jpeg',
            width: targetWidth,
            height: targetHeight,
            motion: 'static' as const,
            range: 'sdr' as const,
            gamut: 'srgb' as const,
            depth: { kind: 'single' as const, bits: 8 },
            alpha: 'opaque' as const,
            maxOutputBytes: 64 * 1024 * 1024,
            readExpiresAt: Date.now() + 60000,
          },
        ] satisfies RenditionProcessingJob[]) {
          const err = await Effect.runPromise(env.port.process(badJob).pipe(Effect.flip));
          expect(err).toBeInstanceOf(SourceFailure);
          expect(err).toMatchObject({ _tag: 'SourceFailure', operation: 'unsupported-path' });
        }
      } finally {
        await env.close();
      }
    });

    it('agrees between mayQualify and qualify for qualified and unqualified resize requests', async () => {
      const env = await setup();
      try {
        const targetWidth = Math.max(1, Math.floor(env.sampleSource.facts.width / 2));
        const targetHeight = Math.max(1, Math.floor(env.sampleSource.facts.height / 2));
        const baseRequest: RenditionRequest = {
          width: targetWidth,
          height: 'inherit',
          format: 'inherit',
          motion: 'inherit',
          range: 'sdr',
          gamut: 'inherit',
          depth: 'auto',
          transparency: 'inherit',
        };
        expect(
          env.port.qualification.mayQualify({
            source: env.sampleSource,
            request: baseRequest,
            reference: env.sampleSource,
            target: { width: targetWidth, height: targetHeight, exact: false },
            sourceSup: null,
            refSup: null,
          })
        ).toBe(true);
        expect(
          env.port.qualification.mayQualify({
            source: env.sampleSource,
            request: { ...baseRequest, format: 'webp' },
            reference: env.sampleSource,
            target: { width: targetWidth, height: targetHeight, exact: false },
            sourceSup: null,
            refSup: null,
          })
        ).toBe(false);
        expect(
          env.port.qualification.mayQualify({
            source: env.sampleSource,
            request: { ...baseRequest, range: 'hdr' },
            reference: env.sampleSource,
            target: { width: targetWidth, height: targetHeight, exact: false },
            sourceSup: null,
            refSup: null,
          })
        ).toBe(false);
      } finally {
        await env.close();
      }
    });
  });
}
