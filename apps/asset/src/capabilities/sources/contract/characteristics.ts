export type RenditionMotion = 'static' | 'animated';
export type RenditionRange = 'sdr' | 'hdr';
export type RenditionGamut = 'srgb' | 'p3' | 'rec2020';
export type RenditionAlpha = 'opaque' | 'binary' | 'fractional';
export type RenditionColor = `#${string}`;
/** How a qualified path keeps the Source's primaries: `keep` retains the Source encoding and
 * profile, `convert` transforms the pixels into the output gamut's profile. */
export type RenditionGamutOperation = 'keep' | 'convert';
/** How a qualified path treats Source alpha: `keep` retains it, `drop` removes it while
 * retaining the underlying color channels, `threshold` makes it binary at 50 percent and
 * `composite` places the Source over an opaque sRGB color. */
export type RenditionAlphaOperation =
  | { readonly kind: 'keep' }
  | { readonly kind: 'drop' }
  | { readonly kind: 'threshold' }
  | { readonly kind: 'composite'; readonly color: RenditionColor };
