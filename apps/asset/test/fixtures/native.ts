import { Layer } from 'effect';
import { sharpTransformerLayer } from '../../src/adapters/assets/index.js';
import {
  initialNativeLimits,
  nativeWorkLayer,
  type NativeLimits,
} from '../../src/adapters/native/index.js';
import { sourceStorageLayer } from '../../src/adapters/sources/index.js';

/** Source storage with its own initial native file budget. */
export const limitedSourceStorage = (options: Parameters<typeof sourceStorageLayer>[0]) =>
  sourceStorageLayer(options).pipe(Layer.provide(nativeWorkLayer()));

/** The legacy delivery transformer with its own native file budget. */
export const limitedTransformer = (
  options: Parameters<typeof sharpTransformerLayer>[0],
  limits: NativeLimits = initialNativeLimits
) => sharpTransformerLayer(options).pipe(Layer.provide(nativeWorkLayer(limits)));
