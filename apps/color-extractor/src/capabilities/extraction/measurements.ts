import {
  COLOR_ANCHORS,
  COLOR_CUTOFFS,
  COLOR_FEATURE_NAMES,
  type ColorFeatureName,
} from '@wallpaperdb/events/color-vocabulary';
import { Data } from 'effect';
import { colorAlgorithmRevision, type ColorMeasurements } from './contract.js';

class InvalidPixelSampleError extends Data.TaggedError('InvalidPixelSampleError')<{
  readonly message: string;
}> {}

type Lab = readonly [number, number, number];
type Hsv = readonly [hue: number, saturation: number, value: number];
type Rgb = readonly [red: number, green: number, blue: number];
const clamp = (value: number) => Math.min(1, Math.max(0, value));
const smoothstep = (value: number) => {
  const x = clamp(value);
  return x * x * (3 - 2 * x);
};

const linearChannels = Float64Array.from({ length: 256 }, (_, channel) => {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
const unpackRgb = (rgb: number): Rgb => [rgb >>> 16, (rgb >>> 8) & 255, rgb & 255];

function rgbToLab([red, green, blue]: Rgb): Lab {
  const r = linearChannels[red],
    g = linearChannels[green],
    b = linearChannels[blue];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
function hsv([red, green, blue]: Rgb): Hsv {
  const r = red / 255,
    g = green / 255,
    b = blue / 255;
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b),
    d = max - min;
  let h =
    d === 0 ? 0 : max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  return [h, max === 0 ? 0 : d / max, max];
}
function coordinates([l, a, b]: Lab) {
  const divisor = Math.max(l, 1e-6),
    relativeA = a / divisor,
    relativeB = b / divisor;
  const strength = smoothstep((Math.hypot(relativeA, relativeB) - 0.03) / 0.09);
  return {
    l,
    a,
    b,
    relativeA,
    relativeB,
    strength,
    lightnessWeight: 1 - 0.75 * strength,
    beta: 0.5 * strength,
    visibility: smoothstep((l - 0.08) / 0.16),
    chroma: Math.hypot(a, b),
  };
}
const anchors = COLOR_ANCHORS.map((anchor) =>
  coordinates(rgbToLab(unpackRgb(Number.parseInt(anchor.hex.slice(1), 16))))
);

const hueSectors = 72;
const labHue = ({ a, b }: { a: number; b: number }) => (Math.atan2(b, a) * 180) / Math.PI + 180;
const hueSector = (hue: number) => Math.floor((hue / 360) * hueSectors) % hueSectors;
// The anchors that can match a color in each hue sector. A full-strength anchor matches only within
// 30 degrees of its own hue, so 31 leaves room for rounding. Weaker anchors can match any hue.
const sectorAnchors = Array.from({ length: hueSectors }, (_, sector) => {
  const sectorWidth = 360 / hueSectors;
  const center = (sector + 0.5) * sectorWidth;
  return [...anchors.entries()].filter(([, anchor]) => {
    const hueDistance = Math.abs(((labHue(anchor) - center + 540) % 360) - 180);
    return anchor.strength < 1 || hueDistance <= 31 + sectorWidth / 2;
  });
});

function hueGate(cosine: number) {
  // Just outside cos(30°) and cos(10°), so borderline colors still take the exact calculation.
  if (cosine < 0.866) return 0;
  if (cosine > 0.985) return 1;
  const angle = (Math.acos(cosine) * 180) / Math.PI;
  return angle >= 30 - 1e-12 ? 0 : smoothstep((30 - angle) / 20);
}

/** Match quality, or -1 outside the anchor's support. */
function hueQuality(
  pixel: ReturnType<typeof coordinates>,
  anchor: ReturnType<typeof coordinates>
): number {
  let gate = 1;
  if (anchor.strength !== 0) {
    const product = pixel.chroma * anchor.chroma;
    const weight =
      product > 1e-14 ? hueGate((pixel.a * anchor.a + pixel.b * anchor.b) / product) : 0;
    gate = 1 - anchor.strength + anchor.strength * weight;
    if (gate <= 0) return -1;
  }
  const dl = pixel.l - anchor.l,
    da = pixel.a - anchor.a,
    db = pixel.b - anchor.b;
  let distance: number;
  if (anchor.strength === 0) distance = Math.hypot(dl, da, db);
  else {
    const relativeA = anchor.l * (pixel.relativeA - anchor.relativeA);
    const relativeB = anchor.l * (pixel.relativeB - anchor.relativeB);
    distance = Math.sqrt(
      (anchor.lightnessWeight * dl) ** 2 +
        (1 - anchor.beta) * (da * da + db * db) +
        anchor.beta * (relativeA * relativeA + relativeB * relativeB)
    );
  }
  if (distance / 0.24 > 1 + 1e-12) return -1;
  const relativeVisibility =
    anchor.visibility > 0 ? Math.min(1, pixel.visibility / anchor.visibility) : 1;
  const visibility = 1 - anchor.strength + anchor.strength * relativeVisibility;
  return visibility > 0 ? visibility * Math.max(0, 1 - distance / 0.24) * gate : -1;
}
const hueRegions: readonly (readonly [name: ColorFeatureName, center: number, width: number])[] = [
  ['red', 4, 46],
  ['orange', 29, 25],
  ['yellow', 58, 24],
  ['green', 127, 61],
  ['teal', 172, 29],
  ['cyan', 191, 32],
  ['blue', 234, 47],
  ['purple', 282, 38],
  ['pink', 334, 44],
  ['brown', 29, 28],
];
function assignHueMemberships(
  [h, s, v]: Hsv,
  lightness: number,
  chroma: number,
  assign: (name: ColorFeatureName, inside: boolean, core: number) => void
): void {
  for (const [name, center, width] of hueRegions) {
    const hueDistance = Math.abs(((h - center + 540) % 360) - 180);
    let inside = hueDistance <= width && s >= 0.18 && v >= 0.09 && chroma >= 0.018;
    if (name === 'pink') inside = inside && lightness >= 0.56;
    if (name === 'brown') inside = inside && lightness >= 0.22 && lightness <= 0.65;
    const palePenalty = name === 'red' ? 1 - clamp((lightness - 0.72) / 0.24) * 0.65 : 1;
    const hueCore = 1 - hueDistance / width;
    const vividness = Math.sqrt(s) * Math.sqrt(v);
    assign(name, inside, hueCore * vividness * palePenalty);
  }
}

const featureCount = COLOR_FEATURE_NAMES.length;

/** Quality per feature: at least 0.5 for each feature the color belongs to, otherwise 0. */
function memberQualities(rgb: Rgb): Float64Array {
  const qualities = new Float64Array(featureCount);
  const hsvColor = hsv(rgb);
  const [, s, v] = hsvColor;
  const [l, a, b] = rgbToLab(rgb),
    chroma = Math.hypot(a, b);
  const assign = (name: ColorFeatureName, inside: boolean, core: number) => {
    if (inside) qualities[COLOR_FEATURE_NAMES.indexOf(name)] = 0.5 + 0.5 * clamp(core);
  };
  assignHueMemberships(hsvColor, l, chroma, assign);
  assign('strict_grayscale', chroma <= 0.005, 1 - chroma / 0.005);
  assign('grayscale', chroma <= 0.035, 1 - chroma / 0.035);
  assign('near_neutral', chroma <= 0.065, 1 - chroma / 0.065);
  assign('black', l <= 0.25, 1 - l / 0.25);
  assign(
    'gray',
    chroma <= 0.045 && l >= 0.2 && l <= 0.88,
    (1 - chroma / 0.045) * (1 - Math.abs(l - 0.54) / 0.34)
  );
  assign('white', chroma <= 0.055 && l >= 0.86, ((1 - chroma / 0.055) * (l - 0.86)) / 0.14);
  assign('dark', l <= 0.5, 1 - l / 0.5);
  assign('light', l >= 0.72, (l - 0.72) / 0.28);
  assign('bright', v >= 0.72 && l >= 0.55, (v - 0.72) / 0.28);
  assign('vivid', s >= 0.55 && v >= 0.5, (((s - 0.55) / 0.45) * (v - 0.5)) / 0.5);
  assign('muted', s <= 0.4 && chroma <= 0.085, 1 - chroma / 0.085);
  return qualities;
}

function measureHueLayers(
  colors: ReadonlyMap<number, number>,
  total: number
): ColorMeasurements['layers'] {
  const masses = new Float64Array(5 * 256),
    qualityMasses = new Float64Array(5 * 256);
  for (const [rgb, count] of colors) {
    const pixel = coordinates(rgbToLab(unpackRgb(rgb)));
    for (const [index, anchor] of sectorAnchors[hueSector(labHue(pixel))]) {
      const quality = hueQuality(pixel, anchor);
      if (quality < 0) continue;
      for (let level = 0; level < COLOR_CUTOFFS.length; level++) {
        const cutoff = COLOR_CUTOFFS[level];
        if (quality + 1e-12 < cutoff) break;
        const offset = level * 256 + index;
        masses[offset] += count;
        qualityMasses[offset] += count * Math.max(cutoff, quality);
      }
    }
  }
  return COLOR_CUTOFFS.map((cutoff, level) => ({
    cutoff,
    coverage: Array.from({ length: 256 }, (_, index) =>
      Math.round((masses[level * 256 + index] / total) * 10000)
    ),
    quality: Array.from({ length: 256 }, (_, index) => {
      const offset = level * 256 + index;
      return masses[offset] ? Math.fround(qualityMasses[offset] / masses[offset]) : 0;
    }),
  }));
}

/** Preserve the frozen hue-index and corpus-features accumulation orders. */
export function measurePixels(rgba: Uint8Array): ColorMeasurements {
  if (rgba.length !== 128 * 128 * 4)
    throw new InvalidPixelSampleError({
      message: 'Expected the complete 128 by 128 RGBA sample',
    });
  const total = rgba.length / 4,
    colors = new Map<number, number>(),
    memberships = new Map<number, Float64Array>();
  const areas = new Float64Array(featureCount),
    qualityMasses = new Float64Array(featureCount);
  // Equal colors share one classification, but qualities are still added pixel by pixel:
  // grouping the sums by color would change their floating-point rounding.
  for (let offset = 0; offset < rgba.length; offset += 4) {
    const alpha = rgba[offset + 3] / 255;
    const rgb =
      (Math.round(rgba[offset] * alpha) << 16) |
      (Math.round(rgba[offset + 1] * alpha) << 8) |
      Math.round(rgba[offset + 2] * alpha);
    colors.set(rgb, (colors.get(rgb) ?? 0) + 1);
    let qualities = memberships.get(rgb);
    if (!qualities) {
      qualities = memberQualities(unpackRgb(rgb));
      memberships.set(rgb, qualities);
    }
    for (let feature = 0; feature < featureCount; feature++) {
      if (qualities[feature] === 0) continue;
      areas[feature]++;
      qualityMasses[feature] += qualities[feature];
    }
  }
  const hueCounts = Array<number>(12).fill(0);
  let chromatic = 0;
  for (const [rgb, count] of colors) {
    const [h, s, v] = hsv(unpackRgb(rgb));
    if (s >= 0.2 && v >= 0.15) {
      hueCounts[Math.min(11, Math.floor(h / 30))] += count;
      chromatic += count;
    }
  }
  const entropy = chromatic
    ? -hueCounts.reduce(
        (n, count) => (count ? n + (count / chromatic) * Math.log(count / chromatic) : n),
        0
      ) / Math.log(12)
    : 0;
  const monochromatic = 1 - entropy;
  const rainbow =
    (hueCounts.filter((count) => count / total >= 0.01).length / 12) * (chromatic / total);
  const setFeature = (name: ColorFeatureName, area: number) => {
    const feature = COLOR_FEATURE_NAMES.indexOf(name);
    areas[feature] = area;
    qualityMasses[feature] = area;
  };
  setFeature('monochromatic', monochromatic * total);
  setFeature('rainbow', rainbow * total);
  return {
    version: colorAlgorithmRevision,
    sampleCount: 16384,
    layers: measureHueLayers(colors, total),
    named: Object.fromEntries(
      COLOR_FEATURE_NAMES.map((name, index) => [
        name,
        {
          coverage: Math.round((areas[index] / total) * 10000),
          quality: areas[index] ? Math.fround(qualityMasses[index] / areas[index]) : 0,
        },
      ])
    ),
  };
}
