import type { PicturePolicy } from '../../src/features/picture-editor';

export const picturePolicy: PicturePolicy = {
  output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
  maxOutputBytes: 5242880,
  temporaryInput: {
    models: ['pq-avif', 'hlg-avif', 'animated-pq-avif'],
    formats: ['image/avif'],
    maxBytes: 52428800,
    maxPixels: 16777216,
    animation: { maxFrames: 10000, maxPixels: 50000000 },
  },
  acceptedSourceFormats: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  animation: { available: true, maxFrames: 190 },
  encoding: { staticQuality: 85, animationQuality: 85 },
};
