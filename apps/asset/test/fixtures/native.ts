import { Layer } from 'effect';
import { nativeWorkLayer } from '../../src/adapters/native/index.js';
import { sourceStorageLayer } from '../../src/adapters/sources/index.js';

/** Source storage with its own initial native file budget. */
export const limitedSourceStorage = (options: Parameters<typeof sourceStorageLayer>[0]) =>
  sourceStorageLayer(options).pipe(Layer.provide(nativeWorkLayer()));
