import { Clock, Effect, Layer, Metric } from 'effect';
import type {
  AspectRatioCategory,
  GeneratedVariant,
  GenerationInput,
  ResolutionPreset,
} from './contract.js';
import {
  GenerateVariants,
  type GenerationUnavailable,
  VariantEvents,
  VariantImages,
} from './contract.js';
import * as messages from './messages.js';

export const ASPECT_RATIO_CATEGORIES = {
  ultrawide: { ratio: 21 / 9, tolerance: 0.1 },
  standard: { ratio: 16 / 9, tolerance: 0.15 },
  phone: { ratio: 9 / 18, tolerance: 0.25 },
} as const;

/**
 * Resolution presets grouped by aspect ratio category.
 * Only presets smaller than the original will be generated.
 */
export const RESOLUTION_PRESETS: Record<AspectRatioCategory, ResolutionPreset[]> = {
  // Standard (16:9) - monitors and TVs
  standard: [
    { width: 3840, height: 2160, label: messages.label4k },
    { width: 2560, height: 1440, label: messages.label1440p },
    { width: 1920, height: 1080, label: messages.label1080p },
    { width: 1600, height: 900, label: messages.label900p },
    { width: 1280, height: 720, label: messages.label720p },
    { width: 854, height: 480, label: messages.label480p },
    { width: 640, height: 360, label: messages.label360p },
  ],

  // Ultrawide (21:9) - gaming monitors
  ultrawide: [
    { width: 5120, height: 2160, label: messages.labelUltrawide5k },
    { width: 3440, height: 1440, label: messages.labelUwqhd },
    { width: 2560, height: 1080, label: messages.labelUwfhd },
  ],

  // Phone (9:16 and taller) - mobile devices
  phone: [
    { width: 1440, height: 3200, label: messages.labelQhdPlusPhone },
    { width: 1080, height: 2400, label: messages.labelFhdPlusPhone },
    { width: 1080, height: 1920, label: messages.labelFhdPhone },
    { width: 720, height: 1280, label: messages.labelHdPhone },
    { width: 480, height: 854, label: messages.labelSdPhone },
  ],
};

/** Match categories in their declared precedence, including the boundary tolerance. */
export function matchAspectRatioCategory(
  width: number,
  height: number
): AspectRatioCategory | null {
  const ratio = width / height;
  for (const category of ['ultrawide', 'standard', 'phone'] as const) {
    const config = ASPECT_RATIO_CATEGORIES[category];
    if (Math.abs(ratio - config.ratio) <= config.ratio * config.tolerance) return category;
  }
  return null;
}

export function getApplicablePresets(width: number, height: number): ResolutionPreset[] {
  const category = matchAspectRatioCategory(width, height);
  return category === null
    ? []
    : RESOLUTION_PRESETS[category].filter(
        (preset) => preset.width < width && preset.height < height
      );
}

/** A rendition keeps one public identity independently of its storage provider and encoding policy. */
export function variantAssetReference(
  variant: Pick<GeneratedVariant, 'wallpaperId' | 'target' | 'format'>
) {
  return {
    owner: 'variant-generator' as const,
    id: `${variant.wallpaperId}:${variant.target.width}x${variant.target.height}:${variant.format}`,
  };
}

export const generationLayer = Layer.effect(
  GenerateVariants,
  Effect.gen(function* () {
    const images = yield* VariantImages;
    const events = yield* VariantEvents;
    return GenerateVariants.of({
      generate: Effect.fn('variant-generation.generate')(function* (input: GenerationInput) {
        if (input.fileType !== 'image') {
          yield* count('skipped', { reason: 'not_image' });
          return { _tag: 'Skipped', reason: 'not_image' } as const;
        }
        const displayed = yield* images.inspect(input);
        const category = matchAspectRatioCategory(displayed.width, displayed.height);
        yield* category === null
          ? count('aspect_ratio_no_match', {
              aspect_ratio: (displayed.width / displayed.height).toFixed(2),
            })
          : count('aspect_ratio_matches', { category });
        const presets = getApplicablePresets(displayed.width, displayed.height);
        if (category !== null) yield* count('presets_selected', { category }, presets.length);
        if (presets.length === 0) {
          yield* count('skipped', { reason: 'no_presets' });
          return { _tag: 'Skipped', reason: 'no_presets' } as const;
        }
        const start = yield* Clock.currentTimeMillis;

        const variants: GeneratedVariant[] = [];
        const failures: GenerationUnavailable[] = [];
        for (const preset of presets) {
          yield* Effect.gen(function* () {
            const variant = yield* images.generate(input, preset);
            yield* events.publish({ input, variant });
            variants.push(variant);
            yield* count('variant_generated', {
              preset_label: preset.label,
              format: input.mimeType,
            });
          }).pipe(
            Effect.catchTag('GenerationUnavailable', (failure) =>
              Effect.gen(function* () {
                failures.push(failure);
                yield* count('variant_failed', {
                  preset_label: preset.label,
                  format: input.mimeType,
                });
              })
            )
          );
        }
        const end = yield* Clock.currentTimeMillis;
        yield* Metric.update(
          Metric.histogram('variant_generator.batch_duration_ms', {
            boundaries: [10, 50, 100, 500, 1000, 5000, 10000, 30000, 60000, 120000],
            attributes: { presets_count: presets.length.toString() },
          }),
          end - start
        );
        if (failures.length > 0) return yield* Effect.fail(failures[0]);
        return { _tag: 'Generated', variants } as const;
      }),
    });
  })
);

function count(name: string, attributes: Record<string, string>, value = 1) {
  return Metric.update(
    Metric.counter(`variant_generator.${name}`, { incremental: true, attributes }),
    value
  );
}
