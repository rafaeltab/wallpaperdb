import { Effect, Layer } from 'effect';
import type { ProfilePrincipal } from '../profile/index.js';
import type { EffectivePicturePolicy, PicturesPolicy } from './contract.js';
import { PictureCodec, Pictures } from './contract.js';
import * as messages from './messages.js';

export const picturesLayer = (policy: PicturesPolicy) =>
  Layer.effect(
    Pictures,
    Effect.gen(function* () {
      const codec = yield* PictureCodec;
      const effectivePolicy: EffectivePicturePolicy = {
        output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
        maxOutputBytes: policy.profilePictureMaxBytes,
        acceptedSourceFormats: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
        animation: { available: true },
        encoding: { staticQuality: 85, animationQuality: 85 },
      };
      const canonicalize = Effect.fn('pictures.canonicalize')(function* (
        principal: ProfilePrincipal,
        bytes: Buffer
      ) {
        if (!principal.profileId)
          return {
            _tag: 'Rejected',
            reason: 'unauthorized',
            message: messages.authenticationRequired,
          } as const;
        const decoded = yield* codec.process(bytes, effectivePolicy);
        if (decoded._tag === 'Rejected') return decoded;
        if (decoded.picture.bytes.length > effectivePolicy.maxOutputBytes)
          return {
            _tag: 'Rejected',
            reason: 'picture-too-large',
            message: messages.pictureTooLarge,
          } as const;
        return decoded;
      });
      return Pictures.of({ canonicalize });
    })
  );
