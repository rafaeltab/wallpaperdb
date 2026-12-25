import type { RenditionColor } from './characteristics.js';

export const renditionSelectors = {
  format: ['jpg', 'png', 'webp', 'avif', 'gif', 'preserve', 'inherit'],
  fit: ['inside', 'contain', 'cover', 'fill'],
  motion: ['preserve', 'inherit', 'static', 'animated'],
  range: ['preserve', 'inherit', 'sdr', 'hdr'],
  gamut: ['preserve', 'inherit', 'srgb', 'p3', 'rec2020'],
  depth: [8, 10, 12, 16],
} as const;
type Selector<K extends keyof typeof renditionSelectors> = (typeof renditionSelectors)[K][number];
/** A normalized Rendition request. Omitted fit selects no automatic mode; omitted depth
 * (`auto`) differs from explicit depth preservation. Padding is present only for contain. */
export interface RenditionRequest {
  readonly width: number | 'preserve' | 'inherit';
  readonly height: number | 'preserve' | 'inherit';
  readonly format: Selector<'format'>;
  readonly fit?: Selector<'fit'>;
  readonly padding?: RenditionColor | 'transparent';
  readonly motion: Selector<'motion'>;
  readonly range: Selector<'range'>;
  readonly gamut: Selector<'gamut'>;
  readonly depth: 'auto' | 'preserve' | 'inherit' | Selector<'depth'>;
  readonly transparency: 'preserve' | 'inherit' | 'coerce' | RenditionColor;
}
export type RenditionRequestNormalization =
  | { readonly kind: 'valid'; readonly request: RenditionRequest }
  | { readonly kind: 'invalid'; readonly reason: string };
export type RenditionFormat = Exclude<RenditionRequest['format'], 'preserve' | 'inherit'>;
export type RenditionFraming = 'proportional' | 'contain' | 'cover' | 'fill';
export interface ResolvedRenditionGeometry {
  readonly width: number;
  readonly height: number;
  readonly exact: boolean;
  readonly fullFrameProportional: boolean;
  readonly framing: 'exact' | RenditionFraming;
  readonly contentWidth: number;
  readonly contentHeight: number;
}
/** `knownValidators` lists validators the caller holds; `any` accepts every Rendition. */
export interface RenditionRead {
  readonly bytes: boolean;
  readonly knownValidators?: 'any' | readonly string[];
}
