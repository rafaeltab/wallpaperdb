import type { PicturePolicy } from '../../src/features/picture-editor';

export const picturePolicy: PicturePolicy = {
  output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
  maxOutputBytes: 5242880,
  temporaryInput: {
    models: [
      'pq-avif',
      'hlg-avif',
      'animated-pq-avif',
      'android-gain-map-jpeg',
      'old-apple-gain-map-jpeg',
      'new-apple-gain-map-jpeg',
    ],
    formats: ['image/avif', 'image/jpeg'],
    maxBytes: 52428800,
    maxPixels: 16777216,
    maxGainMapPixels: 50000000,
    animation: { maxFrames: 95, maxPixels: 25000000 },
  },
  acceptedSourceFormats: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  animation: { available: true, maxFrames: 190 },
  encoding: { staticQuality: 85, animationQuality: 85 },
};
