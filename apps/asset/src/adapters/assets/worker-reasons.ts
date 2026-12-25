import { geometryMismatch } from '../../capabilities/delivery/index.js';

/** The only diagnostics the resize worker may report. */
export const knownReasons = [
  'unsupported_input',
  'input_pixel_limit',
  'corrupt_image',
  geometryMismatch,
  'encoding_failed',
];
