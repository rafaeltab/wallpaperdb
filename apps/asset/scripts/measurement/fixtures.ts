import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createWebpAnimationWriter } from '../../src/adapters/native/index.js';
import {
  initialSourcePolicies,
  type SourceFacts,
  type SourceState,
} from '../../src/capabilities/sources/index.js';

function noisyRgb(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  return sharp(raw, { raw: { width, height, channels: 3 } });
}

function translucentNoise(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 4);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  return sharp(raw, { raw: { width, height, channels: 4 } });
}

async function animation(size: number, count: number) {
  const dir = await mkdtemp(join(tmpdir(), 'measure-animation-'));
  try {
    const path = join(dir, 'animation.webp');
    const writer = await createWebpAnimationWriter(path, { width: size, height: size, loop: 0 });
    try {
      for (let index = 0; index < count; index++)
        await writer.add(
          // Lightly blurred lossy noise keeps 190 frames inside the 5 MiB picture admission.
          await sharp(
            await noisyRgb(size, size)
              .blur(2)
              .modulate({ hue: index * 9 })
              .png()
              .toBuffer()
          )
            .webp({ quality: 80 })
            .toBuffer(),
          100
        );
    } finally {
      await writer.close();
    }
    return await readFile(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface MaterializationFixture {
  readonly name: string;
  readonly assetType: 'wallpaper' | 'picture';
  readonly group: 'common' | 'boundary';
  readonly bytes: Buffer;
  readonly depthBits?: 8 | 16;
}

export async function materializationFixtures(): Promise<MaterializationFixture[]> {
  const wallpaper = (
    name: string,
    group: MaterializationFixture['group'],
    bytes: Buffer,
    depthBits?: 16
  ) => ({ name, assetType: 'wallpaper', group, bytes, depthBits }) as const;
  const picture = (name: string, group: MaterializationFixture['group'], bytes: Buffer) =>
    ({ name, assetType: 'picture', group, bytes }) as const;
  return [
    wallpaper(
      'jpeg-3840x2160',
      'common',
      await noisyRgb(3840, 2160).jpeg({ quality: 92 }).toBuffer()
    ),
    wallpaper(
      'jpeg-2160x3840',
      'common',
      await noisyRgb(2160, 3840).jpeg({ quality: 92 }).toBuffer()
    ),
    wallpaper(
      'webp-3840x2160',
      'common',
      await noisyRgb(3840, 2160).webp({ quality: 90 }).toBuffer()
    ),
    // Smooth opaque 4K PNG keeps under the 50 MiB admission and exercises lossless downscale reuse.
    wallpaper(
      'png-3840x2160',
      'common',
      await noisyRgb(3840, 2160).blur(4).png({ compressionLevel: 6 }).toBuffer()
    ),
    wallpaper('png-alpha-2560x1440', 'common', await translucentNoise(2560, 1440).png().toBuffer()),
    wallpaper(
      'jpeg-5120x2160',
      'common',
      await noisyRgb(5120, 2160).jpeg({ quality: 92 }).toBuffer()
    ),
    wallpaper(
      'jpeg-7680x4320',
      'boundary',
      await noisyRgb(7680, 4320).jpeg({ quality: 92 }).toBuffer()
    ),
    // The largest accepted wallpaper: 100 MP, kept under the 50 MiB admission by light grain.
    wallpaper(
      'jpeg-13332x7499',
      'boundary',
      await noisyRgb(13332, 7499).blur(1).jpeg({ quality: 92 }).toBuffer()
    ),
    wallpaper(
      'png16-3840x2160',
      'boundary',
      await noisyRgb(3840, 2160).toColourspace('rgb16').png().toBuffer(),
      16
    ),
    picture(
      'webp-alpha-512',
      'common',
      await translucentNoise(512, 512).webp({ lossless: true }).toBuffer()
    ),
    picture('webp-animated-512x40', 'common', await animation(512, 40)),
    picture('webp-animated-512x190', 'boundary', await animation(512, 190)),
  ];
}

const mimeTypes = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;

export async function fixtureSourceFacts(fixture: MaterializationFixture): Promise<SourceFacts> {
  const metadata = await sharp(fixture.bytes, {
    limitInputPixels: false,
    animated: true,
  }).metadata();
  const format = metadata.format;
  if (format !== 'jpeg' && format !== 'png' && format !== 'webp')
    throw new Error(`Unsupported fixture format: ${String(format)}`);
  const frames = metadata.pages ?? 1;
  const animated = frames > 1;
  return {
    model: `${animated ? 'animated-' : ''}sdr-${format}`,
    mimeType: mimeTypes[format],
    width: metadata.width ?? 1,
    height: animated ? (metadata.pageHeight ?? 1) : (metadata.height ?? 1),
    byteLength: fixture.bytes.length,
    digest: createHash('sha256').update(fixture.bytes).digest('hex'),
    hasAlpha: metadata.hasAlpha ?? false,
    orientation: 1,
    ...(animated
      ? { animation: { frames, loop: metadata.loop ?? 0, delaysMs: metadata.delay ?? [] } }
      : {}),
  };
}

export function assertAdmitted(fixture: MaterializationFixture, facts: SourceFacts) {
  const { admission } = initialSourcePolicies[fixture.assetType];
  const pixels = facts.width * facts.height;
  if (facts.byteLength > admission.maxBytes || pixels > admission.maxPixels)
    throw new Error(`${fixture.name} exceeds ${fixture.assetType} admission`);
}

export function fixtureSourceState(
  fixture: MaterializationFixture,
  facts: SourceFacts
): SourceState {
  const sourceId = fixture.name;
  return {
    asset: {
      id: `asset-${fixture.name}`,
      applicationId: fixture.assetType,
      assetType: fixture.assetType,
      owner: { namespace: 'measurement', subject: 'owner' },
    },
    sourceSetRevision: '1',
    deliveryRevision: '1',
    defaultSourceId: sourceId,
    initialAnalysisSourceId: sourceId,
    sources: [{ sourceId, layout: 'asset-layout-1', facts }],
    candidates: [],
    nonterminalCandidateCount: 0,
    inspections: {
      [sourceId]: {
        status: 'inspected',
        facts: {
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: fixture.depthBits ?? 8 },
          alpha: facts.hasAlpha ? 'fractional' : 'opaque',
        },
      },
    },
    materialized: [],
  };
}
