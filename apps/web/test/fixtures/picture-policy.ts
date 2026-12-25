import type { PicturePolicy } from '../../src/features/picture-editor';

export const picturePolicy: PicturePolicy = {
  output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
  maxOutputBytes: 5242880,
  maxTemporaryInputBytes: 52428800,
  acceptedSourceFormats: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  animation: { available: true, maxFrames: 190 },
  encoding: { staticQuality: 85, animationQuality: 85 },
};
