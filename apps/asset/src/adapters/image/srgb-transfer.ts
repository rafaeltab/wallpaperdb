/** sRGB signal in [0, 1] to linear light, IEC 61966-2-1. Display P3 uses the same transfer. */
const srgbToLinear = (signal: number) =>
  signal <= 0.04045 ? signal / 12.92 : ((signal + 0.055) / 1.055) ** 2.4;

export const linearToSrgb = (light: number) =>
  light <= 0.0031308 ? light * 12.92 : 1.055 * light ** (1 / 2.4) - 0.055;

/** Linear light of every 8-bit sRGB code. */
export const linearCodes = Float64Array.from({ length: 256 }, (_, code) =>
  srgbToLinear(code / 255)
);

/** SMPTE ST 2084 signal, in which equal steps look about equally large. */
function perceived(nits: number) {
  const power = (nits / 10000) ** (2610 / 16384);
  return ((3424 / 4096 + (2413 / 128) * power) / (1 + (2392 / 128) * power)) ** (2523 / 32);
}

/** How much the perceived light of an SDR display at 203 cd/m2 changes per code at this code. */
export function displaySlope(code: number): number {
  const at = (value: number) => perceived(203 * (linearCodes[value] ?? 0));
  const low = Math.max(0, code - 1);
  const high = Math.min(255, code + 1);
  return (at(high) - at(low)) / (high - low);
}
