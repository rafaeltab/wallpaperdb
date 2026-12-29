/** Test-side color science, written from the ITU-R recommendations and independent of the
 * production path, which only assembles native filter graphs. Rasters are straight RGBA in
 * display-referred cd/m2 with alpha in [0, 1]. */

export type Transfer = 'pq' | 'hlg';
export type Gamut = 'p3' | 'rec2020';
type Primaries = Gamut | 'srgb';

export interface Raster {
  readonly width: number;
  readonly height: number;
  /** Four values per pixel: red, green, blue and alpha. */
  readonly data: Float64Array;
}

const luma: Readonly<Record<Primaries, readonly [number, number, number]>> = {
  rec2020: [0.2627002120112671, 0.6779980715188708, 0.059301716469862],
  p3: [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
  srgb: [0.2126390058715104, 0.715168678767756, 0.0721923153607337],
};
const luminance = (gamut: Primaries, r: number, g: number, b: number) =>
  luma[gamut][0] * r + luma[gamut][1] * g + luma[gamut][2] * b;

// SMPTE ST 2084.
const m1 = 2610 / 16384;
const m2 = 2523 / 32;
const c1 = 3424 / 4096;
const c2 = 2413 / 128;
const c3 = 2392 / 128;
const pqEncode = (nits: number) => {
  const p = (Math.max(nits, 0) / 10000) ** m1;
  return ((c1 + c2 * p) / (1 + c3 * p)) ** m2;
};
const pqDecode = (signal: number) => {
  const p = Math.max(signal, 0) ** (1 / m2);
  return 10000 * (Math.max(p - c1, 0) / (c2 - c3 * p)) ** (1 / m1);
};

// BT.2100 HLG with a 1000 cd/m2 reference display and system gamma 1.2.
const a = 0.17883277;
const b = 0.28466892;
const c = 0.55991073;
const hlgPeak = 1000;
const hlgOetf = (scene: number) =>
  scene <= 1 / 12 ? Math.sqrt(3 * Math.max(scene, 0)) : a * Math.log(12 * scene - b) + c;
const hlgInverseOetf = (signal: number) =>
  signal <= 0.5 ? (signal * signal) / 3 : (Math.exp((signal - c) / a) + b) / 12;

export type Triple = readonly [number, number, number];

/** Display light in cd/m2 to a nonlinear signal in [0, 1]. */
export function encodeTransfer(transfer: Transfer, gamut: Gamut, [r, g, b_]: Triple): Triple {
  if (transfer === 'pq') return [pqEncode(r), pqEncode(g), pqEncode(b_)];
  const display = [r / hlgPeak, g / hlgPeak, b_ / hlgPeak] as const;
  const y = luminance(gamut, ...display);
  // Inverse OOTF: scene = display * Yd^((1 - gamma) / gamma).
  const scale = y > 0 ? y ** ((1 - 1.2) / 1.2) : 0;
  return [hlgOetf(display[0] * scale), hlgOetf(display[1] * scale), hlgOetf(display[2] * scale)];
}

/** A nonlinear signal in [0, 1] to display light in cd/m2. */
export function decodeTransfer(transfer: Transfer, gamut: Gamut, [r, g, b_]: Triple): Triple {
  if (transfer === 'pq') return [pqDecode(r), pqDecode(g), pqDecode(b_)];
  const scene = [hlgInverseOetf(r), hlgInverseOetf(g), hlgInverseOetf(b_)] as const;
  const gain = hlgPeak * Math.max(luminance(gamut, ...scene), 0) ** 0.2;
  return [scene[0] * gain, scene[1] * gain, scene[2] * gain];
}

export function mapColor(raster: Raster, map: (rgb: Triple) => Triple): Raster {
  const data = new Float64Array(raster.data.length);
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b_] = map([raster.data[i] ?? 0, raster.data[i + 1] ?? 0, raster.data[i + 2] ?? 0]);
    data.set([r, g, b_, raster.data[i + 3] ?? 0], i);
  }
  return { width: raster.width, height: raster.height, data };
}

/** A 96x64 chart: a neutral ramp from 0.01 cd/m2 to the peak above reference-white, black,
 * grey and primary patches. With alpha, coverage ramps across the patches around a 50% block.
 * Highlights above 1000 cd/m2 are spaced geometrically so neighbors stay close after grading. */
export function hdrChart(alpha: boolean, peak = 1000): Raster {
  const width = 96;
  const height = 64;
  const ramp = [
    ...Array.from({ length: 16 }, (_, i) => 0.01 * (9 / 0.01) ** (i / 15)),
    ...Array.from({ length: 32 }, (_, i) => 10 + (193 * i) / 31),
    ...Array.from({ length: 48 }, (_, i) =>
      peak === 1000 ? 210 + (790 * i) / 47 : 210 * (peak / 210) ** (i / 47)
    ),
  ];
  const patches: readonly Triple[] = [
    [203, 203, 203],
    [0, 0, 0],
    [18, 18, 18],
    [203, 0, 0],
    [0, 203, 0],
    [0, 0, 203],
  ];
  const data = new Float64Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const level = ramp[x] ?? 0;
      const rgb: Triple =
        y < 32 ? [level, level, level] : (patches[Math.floor(x / 16)] ?? [0, 0, 0]);
      let coverage = 1;
      if (alpha && y >= 32) coverage = y >= 40 && y < 56 && x >= 4 && x < 12 ? 0.5 : x / 95;
      data.set([...rgb, coverage], (y * width + x) * 4);
    }
  return { width, height, data };
}

function triangleWeights(sourceSize: number, targetSize: number) {
  const scale = sourceSize / targetSize;
  const support = Math.max(1, scale);
  return Array.from({ length: targetSize }, (_, target) => {
    const center = (target + 0.5) * scale - 0.5;
    const taps: { index: number; weight: number }[] = [];
    let total = 0;
    for (let i = Math.floor(center - support); i <= Math.ceil(center + support); i++) {
      const weight = Math.max(0, 1 - Math.abs(i - center) / support);
      if (weight === 0) continue;
      // Taps beyond the frame repeat its edge pixel.
      taps.push({ index: Math.min(sourceSize - 1, Math.max(0, i)), weight });
      total += weight;
    }
    return taps.map((tap) => ({ index: tap.index, weight: tap.weight / total }));
  });
}

/** Resamples linear light with an antialiasing triangle filter. Color is weighted by alpha so
 * transparent pixels cannot tint their neighbors. */
export function resample(raster: Raster, width: number, height: number): Raster {
  const columns = triangleWeights(raster.width, width);
  const rows = triangleWeights(raster.height, height);
  const horizontal = new Float64Array(width * raster.height * 4);
  for (let y = 0; y < raster.height; y++)
    for (let x = 0; x < width; x++)
      for (const { index, weight } of columns[x] ?? []) {
        const from = (y * raster.width + index) * 4;
        const to = (y * width + x) * 4;
        const coverage = raster.data[from + 3] ?? 0;
        for (let ch = 0; ch < 3; ch++)
          horizontal[to + ch] =
            (horizontal[to + ch] ?? 0) + weight * coverage * (raster.data[from + ch] ?? 0);
        horizontal[to + 3] = (horizontal[to + 3] ?? 0) + weight * coverage;
      }
  const data = new Float64Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const to = (y * width + x) * 4;
      for (const { index, weight } of rows[y] ?? []) {
        const from = (index * width + x) * 4;
        for (let ch = 0; ch < 4; ch++)
          data[to + ch] = (data[to + ch] ?? 0) + weight * (horizontal[from + ch] ?? 0);
      }
      const coverage = data[to + 3] ?? 0;
      for (let ch = 0; ch < 3; ch++)
        data[to + ch] = coverage > 0 ? (data[to + ch] ?? 0) / coverage : 0;
    }
  return { width, height, data };
}

export function cropCenter(raster: Raster, width: number, height: number): Raster {
  const left = Math.floor((raster.width - width) / 2);
  const top = Math.floor((raster.height - height) / 2);
  const data = new Float64Array(width * height * 4);
  for (let y = 0; y < height; y++)
    data.set(
      raster.data.subarray(
        ((y + top) * raster.width + left) * 4,
        ((y + top) * raster.width + left + width) * 4
      ),
      y * width * 4
    );
  return { width, height, data };
}

/** Keeps a square of whole pixels. */
export function cropSquare(raster: Raster, left: number, top: number, size: number): Raster {
  const data = new Float64Array(size * size * 4);
  for (let y = 0; y < size; y++)
    data.set(
      raster.data.subarray(
        ((y + top) * raster.width + left) * 4,
        ((y + top) * raster.width + left + size) * 4
      ),
      y * size * 4
    );
  return { width: size, height: size, data };
}

/** Turns a raster anticlockwise by quarter turns, then mirrors it: `top-bottom` exchanges rows,
 * `left-right` exchanges columns. This is how an AVIF container's `irot` and `imir` display. */
export function turnAndMirror(
  raster: Raster,
  quarterTurns: 0 | 1 | 2 | 3,
  mirror: 'none' | 'top-bottom' | 'left-right'
): Raster {
  let current = raster;
  for (let turn = 0; turn < quarterTurns; turn++) {
    const { width, height } = current;
    const data = new Float64Array(current.data.length);
    // A point at (x, y) lands at (y, width - 1 - x) in the height x width result.
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        data.set(
          current.data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4),
          ((width - 1 - x) * height + y) * 4
        );
    current = { width: height, height: width, data };
  }
  if (mirror === 'none') return current;
  const { width, height } = current;
  const data = new Float64Array(current.data.length);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const toX = mirror === 'left-right' ? width - 1 - x : x;
      const toY = mirror === 'top-bottom' ? height - 1 - y : y;
      data.set(
        current.data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4),
        (toY * width + toX) * 4
      );
    }
  return { width, height, data };
}

// BT.2124 Delta E ITP, from display light in BT.2020 primaries.
export type Matrix = readonly [Triple, Triple, Triple];
// D65 RGB to CIE XYZ from each gamut's chromaticities (CSS Color 4 conversion matrices).
export const toXyz: Readonly<Record<Primaries, Matrix>> = {
  rec2020: [
    [0.6369580483012914, 0.1446169035862083, 0.1688809751641721],
    [0.2627002120112671, 0.6779980715188708, 0.059301716469862],
    [0, 0.0280726930490874, 1.060985057710791],
  ],
  p3: [
    [0.4865709486482162, 0.2656676931690931, 0.1982172852343625],
    [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
    [0, 0.0451133818589026, 1.043944368900976],
  ],
  srgb: [
    [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
    [0.2126390058715104, 0.715168678767756, 0.0721923153607337],
    [0.0193308187155918, 0.119194779794626, 0.9505321522496608],
  ],
};
export const apply = (m: Matrix, v: Triple): Triple => [
  m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
  m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
  m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
];
export function inverse([[a_, b1, c_], [d, e, f], [g, h, i]]: Matrix): Matrix {
  const det = a_ * (e * i - f * h) - b1 * (d * i - f * g) + c_ * (d * h - e * g);
  return [
    [(e * i - f * h) / det, (c_ * h - b1 * i) / det, (b1 * f - c_ * e) / det],
    [(f * g - d * i) / det, (a_ * i - c_ * g) / det, (c_ * d - a_ * f) / det],
    [(d * h - e * g) / det, (b1 * g - a_ * h) / det, (a_ * e - b1 * d) / det],
  ];
}
export const xyzToRec2020 = inverse(toXyz.rec2020);
function itp(gamut: Primaries, rgb: Triple): Triple {
  const [r, g, b_] = gamut === 'rec2020' ? rgb : apply(xyzToRec2020, apply(toXyz[gamut], rgb));
  const l = pqEncode((1688 * r + 2146 * g + 262 * b_) / 4096);
  const m_ = pqEncode((683 * r + 2951 * g + 462 * b_) / 4096);
  const s = pqEncode((99 * r + 309 * g + 3688 * b_) / 4096);
  return [
    0.5 * l + 0.5 * m_,
    (3305 * l - 6806.5 * m_ + 3501.5 * s) / 4096,
    (17933 * l - 17390 * m_ - 543 * s) / 4096,
  ];
}

export interface Thresholds {
  readonly deltaEMean: number;
  readonly deltaEP95: number;
  readonly deltaEMax: number;
  readonly luminanceRelativeP95: number;
  readonly luminanceFloorNits: number;
}

export interface Summary {
  readonly mean: number;
  readonly p95: number;
  readonly max: number;
}
export function summarize(values: number[]): Summary {
  // A typed array sorts numbers without a comparator, several times faster on a whole picture.
  const sorted = Float64Array.from(values).sort();
  const rank = 0.95 * (sorted.length - 1);
  const low = sorted[Math.floor(rank)] ?? 0;
  const high = sorted[Math.ceil(rank)] ?? low;
  return {
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
    p95: low + (high - low) * (rank - Math.floor(rank)),
    max: sorted[sorted.length - 1] ?? 0,
  };
}

export interface RegionResult {
  readonly samples: number;
  readonly deltaE: Summary;
  readonly luminanceRelative: Summary;
}
export interface Appearance {
  readonly failures: string[];
  readonly regions: Readonly<Record<'shadow' | 'midtone' | 'highlight', RegionResult | undefined>>;
  readonly maxAlphaError: number;
}

const regionOf = (nits: number) =>
  nits <= 10 ? 'shadow' : nits <= 203.000001 ? 'midtone' : 'highlight';

/** Compares visible pixels of matched rasters by luminance region: shadows to 10 cd/m2,
 * midtones to reference white at 203 cd/m2, and highlights above it. No region can hide behind
 * a whole-image average. */
export function compareAppearance(
  reference: Raster,
  actual: Raster,
  gamut: Primaries,
  limits: Thresholds
): Appearance {
  if (reference.width !== actual.width || reference.height !== actual.height)
    return {
      failures: ['geometry'],
      regions: { shadow: undefined, midtone: undefined, highlight: undefined },
      maxAlphaError: Number.POSITIVE_INFINITY,
    };
  const samples = {
    shadow: { deltaE: [] as number[], relative: [] as number[] },
    midtone: { deltaE: [] as number[], relative: [] as number[] },
    highlight: { deltaE: [] as number[], relative: [] as number[] },
  };
  let maxAlphaError = 0;
  for (let i = 0; i < reference.data.length; i += 4) {
    const alpha = reference.data[i + 3] ?? 0;
    maxAlphaError = Math.max(maxAlphaError, Math.abs(alpha - (actual.data[i + 3] ?? 0)));
    if (alpha <= 0) continue;
    const ref: Triple = [
      reference.data[i] ?? 0,
      reference.data[i + 1] ?? 0,
      reference.data[i + 2] ?? 0,
    ];
    const act: Triple = [actual.data[i] ?? 0, actual.data[i + 1] ?? 0, actual.data[i + 2] ?? 0];
    const refY = luminance(gamut, ...ref);
    const actY = luminance(gamut, ...act);
    const [i1, t1, p1] = itp(gamut, ref);
    const [i2, t2, p2] = itp(gamut, act);
    const region = samples[regionOf(refY)];
    region.deltaE.push(720 * Math.hypot(i1 - i2, t1 - t2, p1 - p2));
    region.relative.push(
      Math.max(Math.abs(actY - refY) - limits.luminanceFloorNits, 0) /
        Math.max(refY, limits.luminanceFloorNits)
    );
  }
  const failures: string[] = [];
  const result = (name: 'shadow' | 'midtone' | 'highlight'): RegionResult | undefined => {
    const region = samples[name];
    if (region.deltaE.length === 0) return undefined;
    const deltaE = summarize(region.deltaE);
    const luminanceRelative = summarize(region.relative);
    if (deltaE.mean > limits.deltaEMean) failures.push(`${name}.deltaEMean=${deltaE.mean}`);
    if (deltaE.p95 > limits.deltaEP95) failures.push(`${name}.deltaEP95=${deltaE.p95}`);
    if (deltaE.max > limits.deltaEMax) failures.push(`${name}.deltaEMax=${deltaE.max}`);
    if (luminanceRelative.p95 > limits.luminanceRelativeP95)
      failures.push(`${name}.luminanceRelativeP95=${luminanceRelative.p95}`);
    return { samples: region.deltaE.length, deltaE, luminanceRelative };
  };
  return {
    regions: {
      shadow: result('shadow'),
      midtone: result('midtone'),
      highlight: result('highlight'),
    },
    failures,
    maxAlphaError,
  };
}
