export type RenditionMotion = 'static' | 'animated';
export type RenditionRange = 'sdr' | 'hdr';
export type RenditionGamut = 'srgb' | 'p3' | 'rec2020';
export type RenditionAlpha = 'opaque' | 'binary' | 'fractional';
/** How a qualified path keeps the Source's primaries: `keep` retains the Source encoding and
 * profile, `convert` transforms the pixels into the output gamut's profile. */
export type RenditionGamutOperation = 'keep' | 'convert';
