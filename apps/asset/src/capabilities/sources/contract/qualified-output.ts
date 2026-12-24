import type {
  RenditionAlpha,
  RenditionFormat,
  RenditionGamut,
  RenditionMotion,
  RenditionRange,
  SourceDepth,
} from '../contract.js';

/** One distinct output a processor qualifies for a Source at its full frame. */
export interface QualifiedOutput {
  readonly format: RenditionFormat;
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
}
