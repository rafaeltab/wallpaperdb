import { isDeepStrictEqual } from 'node:util';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  SourceFailure,
  type AcceptedSource,
  type QualifiedOutput,
  type RenditionProcessingJob,
  type RenditionProcessorPort,
  type RenditionRequest,
  type SupplementaryFacts,
} from '../../src/capabilities/sources/index.js';

const mimeTypes = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
} as const;

export interface RenditionProcessorContractParticipant {
  readonly port: RenditionProcessorPort;
  readonly sampleSource: AcceptedSource;
  readonly sampleSupplementary: SupplementaryFacts;
  /** An opaque sRGB animated WebP whose delays both GIF and WebP keep. */
  readonly sampleAnimation: AcceptedSource;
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
            framing: 'proportional',
            contentWidth: targetWidth,
            contentHeight: targetHeight,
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
          framing: 'proportional',
          contentWidth: targetWidth,
          contentHeight: targetHeight,
          motion: qualified.motion,
          range: qualified.range,
          gamut: qualified.gamut,
          depth: qualified.depth,
          alpha: qualified.alpha,
          gamutOperation: qualified.gamutOperation,
          alphaOperation: qualified.alphaOperation,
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

    it('declares only outputs it qualifies at the full frame', async () => {
      const env = await setup();
      try {
        const { width, height } = env.sampleSource.facts;
        const outputs = env.port.qualification.outputs(
          env.sampleSource.facts,
          env.sampleSupplementary,
          { maxAnimationFrames: 10000, maxAnimationPixels: 50000000 }
        );
        expect(outputs.length).toBeGreaterThan(0);
        const modes = (alpha: QualifiedOutput['alpha']) =>
          [
            { kind: 'preserve-alpha', alpha },
            { kind: 'coerce' },
            { kind: 'background', color: '#000000' },
          ] as const;
        for (const output of outputs) {
          const qualifies = modes(output.alpha).some((transparency) => {
            const qualified = env.port.qualification.qualify({
              source: env.sampleSource,
              supplementary: env.sampleSupplementary,
              target: {
                width,
                height,
                framing: 'proportional',
                contentWidth: width,
                contentHeight: height,
                exactGeometry: false,
                format: output.format,
                mimeType: mimeTypes[output.format],
                motion: output.motion,
                range: 'sdr',
                gamut: output.gamut,
                depth: { kind: 'exact', depth: output.depth },
                transparency,
              },
            });
            return (
              qualified !== undefined &&
              isDeepStrictEqual(
                {
                  format: qualified.format,
                  motion: qualified.motion,
                  gamut: qualified.gamut,
                  depth: qualified.depth,
                  alpha: qualified.alpha,
                },
                { ...output }
              )
            );
          });
          expect(qualifies, JSON.stringify(output)).toBe(true);
        }
      } finally {
        await env.close();
      }
    });

    it('declines unqualified paths in both qualification and process (including an unsupported output depth)', async () => {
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
              framing: 'proportional',
              contentWidth: targetWidth,
              contentHeight: targetHeight,
              exactGeometry: false,
              format: 'webp',
              mimeType: 'image/webp',
              motion: 'static',
              range: 'sdr',
              gamut: 'rec2020',
              depth: { kind: 'auto' },
              transparency: { kind: 'preserve-alpha', alpha: 'opaque' },
            },
          })
        ).toBeUndefined();

        const resizeJob = {
          assetId: 'asset_contract',
          sourceId: env.sampleSource.sourceId,
          sourceFacts: env.sampleSource.facts,
          path: 'sdr-resize' as const,
          format: 'webp' as const,
          mimeType: 'image/webp',
          width: targetWidth,
          height: targetHeight,
          framing: 'proportional',
          contentWidth: targetWidth,
          contentHeight: targetHeight,
          motion: 'static' as const,
          range: 'sdr' as const,
          gamut: 'srgb' as const,
          depth: { kind: 'single' as const, bits: 16 },
          alpha: 'opaque' as const,
          gamutOperation: 'keep' as const,
          alphaOperation: { kind: 'keep' as const },
          maxOutputBytes: 64 * 1024 * 1024,
          readExpiresAt: Date.now() + 60000,
        } satisfies RenditionProcessingJob;
        for (const badJob of [
          resizeJob,
          // Gamut conversion is only faithful between 8-bit samples.
          {
            ...resizeJob,
            path: 'convert' as const,
            format: 'png' as const,
            mimeType: 'image/png',
            gamut: 'p3' as const,
            gamutOperation: 'convert' as const,
          },
          // Compositing leaves no fractional alpha.
          {
            ...resizeJob,
            depth: { kind: 'single' as const, bits: 8 },
            alpha: 'fractional' as const,
            alphaOperation: { kind: 'composite' as const, color: '#ffffff' },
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
            framing: 'proportional',
            contentWidth: targetWidth,
            contentHeight: targetHeight,
            motion: 'static' as const,
            range: 'sdr' as const,
            gamut: 'srgb' as const,
            depth: { kind: 'single' as const, bits: 8 },
            alpha: 'opaque' as const,
            gamutOperation: 'keep' as const,
            alphaOperation: { kind: 'keep' as const },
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

    it('qualifies and processes animated GIF and first-frame output of an animation with its timing', async () => {
      const env = await setup();
      try {
        const source = env.sampleAnimation;
        const { width, height } = source.facts;
        const request: RenditionRequest = {
          width: 'inherit',
          height: 'inherit',
          format: 'gif',
          motion: 'preserve',
          range: 'sdr',
          gamut: 'srgb',
          depth: 'auto',
          transparency: 'preserve',
        };
        const potential = (change: Partial<RenditionRequest>) =>
          env.port.qualification.mayQualify({
            source,
            request: { ...request, ...change },
            reference: source,
            target: { width, height, exact: true, framing: 'proportional' },
            sourceSup: null,
            refSup: null,
          });
        expect(potential({})).toBe(true);
        expect(potential({ format: 'avif' })).toBe(false);
        expect(potential({ format: 'avif', motion: 'static' })).toBe(true);
        const target = (motion: 'static' | 'animated', format: 'gif' | 'png') =>
          ({
            width,
            height,
            framing: 'proportional',
            contentWidth: width,
            contentHeight: height,
            exactGeometry: true,
            format,
            mimeType: `image/${format}`,
            motion,
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'auto' },
            transparency: { kind: 'preserve-alpha', alpha: 'opaque' },
          }) as const;
        for (const [motion, format] of [
          ['animated', 'gif'],
          ['static', 'png'],
        ] as const) {
          const qualified = env.port.qualification.qualify({
            source,
            supplementary: env.sampleSupplementary,
            target: target(motion, format),
          });
          expect(qualified).toMatchObject({ path: 'convert', format, motion });
          if (!qualified) throw new Error('Expected qualified path');
          const result = await Effect.runPromise(
            env.port.process({
              assetId: 'asset_contract',
              sourceId: source.sourceId,
              sourceFacts: source.facts,
              path: qualified.path,
              format: qualified.format,
              mimeType: qualified.mimeType,
              width,
              height,
              framing: 'proportional',
              contentWidth: width,
              contentHeight: height,
              motion: qualified.motion,
              range: qualified.range,
              gamut: qualified.gamut,
              depth: qualified.depth,
              alpha: qualified.alpha,
              gamutOperation: qualified.gamutOperation,
              alphaOperation: qualified.alphaOperation,
              maxOutputBytes: 64 * 1024 * 1024,
              readExpiresAt: Date.now() + 60000,
            })
          );
          if (result.kind !== 'processed') throw new Error('Expected processed');
          expect(result.facts).toMatchObject({ width, height, format, motion, alpha: 'opaque' });
          expect(result.facts.animation).toEqual(
            motion === 'animated' ? source.facts.animation : undefined
          );
          await Effect.runPromise(result.close());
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
            target: {
              width: targetWidth,
              height: targetHeight,
              exact: false,
              framing: 'proportional',
            },
            sourceSup: null,
            refSup: null,
          })
        ).toBe(true);
        expect(
          env.port.qualification.mayQualify({
            source: env.sampleSource,
            request: { ...baseRequest, format: 'webp', depth: 16 },
            reference: env.sampleSource,
            target: {
              width: targetWidth,
              height: targetHeight,
              exact: false,
              framing: 'proportional',
            },
            sourceSup: null,
            refSup: null,
          })
        ).toBe(false);
        expect(
          env.port.qualification.mayQualify({
            source: env.sampleSource,
            request: { ...baseRequest, range: 'hdr' },
            reference: env.sampleSource,
            target: {
              width: targetWidth,
              height: targetHeight,
              exact: false,
              framing: 'proportional',
            },
            sourceSup: null,
            refSup: null,
          })
        ).toBe(false);
      } finally {
        await env.close();
      }
    });

    const framingTarget = (env: RenditionProcessorContractParticipant) => {
      const w = Math.max(2, Math.floor(env.sampleSource.facts.width / 2));
      const h = Math.max(2, Math.floor(env.sampleSource.facts.height / 2));
      const paddedH = Math.min(env.sampleSource.facts.height, h + 20);
      const target = {
        width: w,
        height: paddedH,
        exactGeometry: false,
        format: 'jpg' as const,
        mimeType: 'image/jpeg',
        motion: 'static' as const,
        range: 'sdr' as const,
        gamut: 'srgb' as const,
        depth: { kind: 'exact' as const, depth: { kind: 'single' as const, bits: 8 } },
        transparency: { kind: 'preserve-alpha' as const, alpha: 'opaque' as const },
      };
      return { w, h, paddedH, target };
    };

    it('qualifies and processes contain, cover and fill jobs', async () => {
      const env = await setup();
      try {
        const { w, h, paddedH, target } = framingTarget(env);

        const containQualified = env.port.qualification.qualify({
          source: env.sampleSource,
          supplementary: env.sampleSupplementary,
          target: {
            ...target,
            fit: 'contain',
            padding: '#000000',
            framing: 'contain',
            contentWidth: w,
            contentHeight: h,
          },
        });
        expect(containQualified).toMatchObject({
          path: 'sdr-resize',
          format: 'jpg',
          alpha: 'opaque',
        });
        if (!containQualified) throw new Error('Expected contain path');

        for (const framingJob of [
          {
            framing: 'contain' as const,
            width: w,
            height: paddedH,
            contentWidth: w,
            contentHeight: h,
            padding: '#000000' as const,
          },
          {
            framing: 'cover' as const,
            width: w,
            height: paddedH,
            contentWidth: w,
            contentHeight: paddedH,
          },
          {
            framing: 'fill' as const,
            width: w,
            height: paddedH,
            contentWidth: w,
            contentHeight: paddedH,
          },
        ]) {
          const res = await Effect.runPromise(
            env.port.process({
              assetId: 'asset_contract',
              sourceId: env.sampleSource.sourceId,
              sourceFacts: env.sampleSource.facts,
              path: containQualified.path,
              format: containQualified.format,
              mimeType: containQualified.mimeType,
              motion: containQualified.motion,
              range: containQualified.range,
              gamut: containQualified.gamut,
              depth: containQualified.depth,
              alpha: containQualified.alpha,
              gamutOperation: containQualified.gamutOperation,
              alphaOperation: containQualified.alphaOperation,
              maxOutputBytes: 64 * 1024 * 1024,
              readExpiresAt: Date.now() + 60000,
              ...framingJob,
            })
          );
          expect(res.kind).toBe('processed');
          if (res.kind !== 'processed') throw new Error('Expected processed');
          expect(res.facts).toMatchObject({
            width: w,
            height: paddedH,
            format: 'jpg',
            orientation: 1,
          });
          await Effect.runPromise(res.close());
        }
      } finally {
        await env.close();
      }
    });

    it.each([
      ['#ff8800', false],
      ['#000000', true],
      ['#ffffff', true],
    ] as const)(
      'agrees between qualify and mayQualify on %s contain padding for a Rec. 2020 output (qualifies=%s)',
      async (padding, qualifies) => {
        const env = await setup();
        try {
          const { w, h, paddedH, target } = framingTarget(env);
          const qualified = env.port.qualification.qualify({
            source: env.sampleSource,
            supplementary: { ...env.sampleSupplementary, gamut: 'rec2020' },
            target: {
              ...target,
              gamut: 'rec2020',
              fit: 'contain',
              padding,
              framing: 'contain',
              contentWidth: w,
              contentHeight: h,
            },
          });
          expect(qualified !== undefined).toBe(qualifies);
          expect(
            env.port.qualification.mayQualify({
              source: env.sampleSource,
              request: {
                width: w,
                height: paddedH,
                format: 'inherit',
                fit: 'contain',
                padding,
                motion: 'inherit',
                range: 'sdr',
                gamut: 'rec2020',
                depth: 'auto',
                transparency: 'inherit',
              },
              reference: env.sampleSource,
              target: { width: w, height: paddedH, exact: false, framing: 'contain' },
              sourceSup: null,
              refSup: null,
            })
          ).toBe(qualifies);
        } finally {
          await env.close();
        }
      }
    );

    it.each([
      ['webp', 'srgb', { kind: 'auto' }, 'keep'],
      ['png', 'p3', { kind: 'exact', depth: { kind: 'single', bits: 8 } }, 'convert'],
      ['png', 'srgb', { kind: 'exact', depth: { kind: 'single', bits: 16 } }, 'keep'],
      ['avif', 'srgb', { kind: 'auto' }, 'keep'],
      ['gif', 'srgb', { kind: 'auto' }, 'keep'],
    ] as const)(
      'qualifies a %s %s conversion in qualify and mayQualify and processes it with truthful facts',
      async (format, gamut, depth, gamutOperation) => {
        const env = await setup();
        try {
          const width = Math.max(1, Math.floor(env.sampleSource.facts.width / 2));
          const height = Math.max(1, Math.floor(env.sampleSource.facts.height / 2));
          const mimeType = `image/${format}`;
          const qualified = env.port.qualification.qualify({
            source: env.sampleSource,
            supplementary: env.sampleSupplementary,
            target: {
              width,
              height,
              framing: 'proportional',
              contentWidth: width,
              contentHeight: height,
              exactGeometry: false,
              format,
              mimeType,
              motion: 'static',
              range: 'sdr',
              gamut,
              depth,
              transparency: { kind: 'coerce' },
            },
          });
          const bits = depth.kind === 'exact' ? depth.depth.bits : 8;
          expect(qualified).toEqual({
            path: 'convert',
            format,
            mimeType,
            motion: 'static',
            range: 'sdr',
            gamut,
            depth: { kind: 'single', bits },
            alpha: 'opaque',
            gamutOperation,
            alphaOperation: { kind: 'keep' },
          });
          if (!qualified) throw new Error('Expected qualified conversion');
          expect(
            env.port.qualification.mayQualify({
              source: env.sampleSource,
              request: {
                width,
                height: 'inherit',
                format,
                motion: 'inherit',
                range: 'sdr',
                gamut,
                depth: depth.kind === 'exact' ? depth.depth.bits : 'auto',
                transparency: 'coerce',
              },
              reference: env.sampleSource,
              target: { width, height, exact: false, framing: 'proportional' },
              sourceSup: null,
              refSup: null,
            })
          ).toBe(true);
          const result = await Effect.runPromise(
            env.port.process({
              assetId: 'asset_contract',
              sourceId: env.sampleSource.sourceId,
              sourceFacts: env.sampleSource.facts,
              ...qualified,
              width,
              height,
              framing: 'proportional',
              contentWidth: width,
              contentHeight: height,
              maxOutputBytes: 64 * 1024 * 1024,
              readExpiresAt: Date.now() + 60000,
            })
          );
          if (result.kind !== 'processed') throw new Error('Expected processed conversion');
          expect(result.facts).toMatchObject({
            width,
            height,
            format,
            mimeType,
            motion: 'static',
            range: 'sdr',
            gamut,
            depth: { kind: 'single', bits },
            alpha: 'opaque',
            orientation: 1,
          });
          await Effect.runPromise(result.close());
        } finally {
          await env.close();
        }
      }
    );

    it('qualifies unused colored contain padding for a Rec. 2020 output in qualify and mayQualify', async () => {
      const env = await setup();
      try {
        const w = Math.max(1, Math.floor(env.sampleSource.facts.width / 2));
        const h = Math.max(1, Math.floor(env.sampleSource.facts.height / 2));
        expect(
          env.port.qualification.qualify({
            source: env.sampleSource,
            supplementary: { ...env.sampleSupplementary, gamut: 'rec2020' },
            target: {
              width: w,
              height: h,
              exactGeometry: false,
              format: 'jpg',
              mimeType: 'image/jpeg',
              motion: 'static',
              range: 'sdr',
              gamut: 'rec2020',
              depth: { kind: 'exact', depth: { kind: 'single', bits: 8 } },
              transparency: { kind: 'preserve-alpha', alpha: 'opaque' },
              fit: 'contain',
              padding: '#ff8800',
              framing: 'proportional',
              contentWidth: w,
              contentHeight: h,
            },
          })
        ).toMatchObject({ path: 'sdr-resize', gamut: 'rec2020' });
        expect(
          env.port.qualification.mayQualify({
            source: env.sampleSource,
            request: {
              width: w,
              height: h,
              format: 'inherit',
              fit: 'contain',
              padding: '#ff8800',
              motion: 'inherit',
              range: 'sdr',
              gamut: 'rec2020',
              depth: 'auto',
              transparency: 'inherit',
            },
            reference: env.sampleSource,
            target: { width: w, height: h, exact: false, framing: 'proportional' },
            sourceSup: null,
            refSup: null,
          })
        ).toBe(true);
      } finally {
        await env.close();
      }
    });

    it('declines transparent contain padding for JPEG in qualification, mayQualify and process', async () => {
      const env = await setup();
      try {
        const { w, h, paddedH, target } = framingTarget(env);
        expect(
          env.port.qualification.qualify({
            source: env.sampleSource,
            supplementary: env.sampleSupplementary,
            target: {
              ...target,
              fit: 'contain',
              padding: 'transparent',
              framing: 'contain',
              contentWidth: w,
              contentHeight: h,
            },
          })
        ).toBeUndefined();
        expect(
          env.port.qualification.mayQualify({
            source: env.sampleSource,
            request: {
              width: w,
              height: paddedH,
              format: 'inherit',
              fit: 'contain',
              padding: 'transparent',
              motion: 'inherit',
              range: 'sdr',
              gamut: 'inherit',
              depth: 'auto',
              transparency: 'coerce',
            },
            reference: env.sampleSource,
            target: { width: w, height: paddedH, exact: false, framing: 'contain' },
            sourceSup: null,
            refSup: null,
          })
        ).toBe(false);
        const err = await Effect.runPromise(
          env.port
            .process({
              assetId: 'asset_contract',
              sourceId: env.sampleSource.sourceId,
              sourceFacts: env.sampleSource.facts,
              path: 'sdr-resize',
              format: 'jpg',
              mimeType: 'image/jpeg',
              width: w,
              height: paddedH,
              framing: 'contain',
              contentWidth: w,
              contentHeight: h,
              padding: 'transparent',
              motion: 'static',
              range: 'sdr',
              gamut: 'srgb',
              depth: { kind: 'single', bits: 8 },
              alpha: 'binary',
              gamutOperation: 'keep',
              alphaOperation: { kind: 'keep' },
              maxOutputBytes: 64 * 1024 * 1024,
              readExpiresAt: Date.now() + 60000,
            })
            .pipe(Effect.flip)
        );
        expect(err).toMatchObject({ _tag: 'SourceFailure', operation: 'unsupported-path' });
      } finally {
        await env.close();
      }
    });
  });
}
