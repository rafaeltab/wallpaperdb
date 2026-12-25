/** Test-side checks of explicit SDR output, independent of the production path. The reference
 * derives its shoulder from the boundary constraints F(knee) = knee, F'(knee) = 1 and
 * F(peak) = 1 instead of from FFmpeg's implementation, and converts primaries through D65 XYZ.
 * Ported unchanged from the HDR research suite (commit fd1c43e7): `sdr_reference.py`,
 * `evaluate_sdr_tone_map` and the `tone_map` and `sdr-8` limits. */
import {
  apply,
  type Gamut,
  inverse,
  type Matrix,
  type Raster,
  type Summary,
  summarize,
  type Thresholds,
  toXyz,
  type Triple,
  xyzToRec2020,
} from './hdr-color.js';

// D65 sRGB to CIE XYZ (CSS Color 4 conversion matrix).
const srgbToXyz: Matrix = [
  [0.4123907992659595, 0.357584339383878, 0.1804807884018343],
  [0.2126390058715104, 0.7151686787677559, 0.07219231536902],
  [0.0193308187155918, 0.1191947797946259, 0.9505321522496608],
];
const xyzToSrgb = inverse(srgbToXyz);

const srgbEncode = (linear: number) =>
  linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
const srgbDecode = (signal: number) =>
  signal <= 0.04045 ? signal / 12.92 : ((signal + 0.055) / 1.055) ** 2.4;
/** SDR is measured on a display whose nominal white is 100 cd/m2. */
const sdrWhiteNits = 100;
const clip = (value: number) => Math.min(1, Math.max(0, value));

/** The fixed grade, stated independently of the native filter. Its peak anchors the curve and
 * does not limit the light: brighter samples clip. */
const grade = { exposure: 1.1, knee: 0.6, peakNits: 1000 } as const;

function mapPixels(raster: Raster, map: (rgb: Triple) => Triple): Raster {
  const data = new Float64Array(raster.data.length);
  for (let i = 0; i < data.length; i += 4) {
    const rgb = map([raster.data[i] ?? 0, raster.data[i + 1] ?? 0, raster.data[i + 2] ?? 0]);
    data.set([...rgb, raster.data[i + 3] ?? 0], i);
  }
  return { width: raster.width, height: raster.height, data };
}

/** The sRGB signal the tone policy asks for display light in cd/m2: relative-colorimetric, so
 * in-gamut colors are kept and channels outside sRGB are clipped. */
export function referenceSrgb(light: Raster, gamut: Gamut): Raster {
  const { exposure: factor, knee, peakNits } = grade;
  const exposure = (factor * srgbDecode(0.9)) / 203;
  const peak = peakNits * exposure;
  return mapPixels(light, (nits) => {
    const rgb = nits.map((value) => value * exposure) as unknown as Triple;
    const maximum = Math.max(...rgb);
    const distance = Math.max(maximum - knee, 0);
    const shoulder = knee + distance / (1 + (distance * (peak - 1)) / ((1 - knee) * (peak - knee)));
    const scale = maximum > 0 ? (maximum <= knee ? maximum : shoulder) / maximum : 1;
    const graded = rgb.map((value) => value * scale * 0.99) as unknown as Triple;
    const [r, g, b] = apply(xyzToSrgb, apply(toXyz[gamut], graded));
    return [srgbEncode(clip(r)), srgbEncode(clip(g)), srgbEncode(clip(b))];
  });
}

/** An sRGB signal as display light in BT.2020 primaries, for the appearance comparison. */
export function srgbToRec2020Light(signal: Raster): Raster {
  return mapPixels(signal, ([r, g, b]) =>
    apply(
      xyzToRec2020,
      apply(srgbToXyz, [
        sdrWhiteNits * srgbDecode(r),
        sdrWhiteNits * srgbDecode(g),
        sdrWhiteNits * srgbDecode(b),
      ])
    )
  );
}

/** Limits of SDR output against its reference at matched geometry, per luminance region. */
export const sdrThresholds: Thresholds = {
  deltaEMean: 1,
  deltaEP95: 3,
  deltaEMax: 8,
  luminanceRelativeP95: 0.06,
  luminanceFloorNits: 0.1,
};

/** The tone policy: 203 cd/m2 reference white sits at 0.90 sRGB signal, darker tones keep
 * their contrast against a linear exposure through that anchor, and highlights roll off
 * smoothly without reaching encoded white early. */
const tone = {
  whiteSignal: 0.9,
  whiteSignalTolerance: 0.025,
  whiteProbeToleranceNits: 2,
  shadowRelativeP95: 0.2,
  midtoneRelativeP95: 0.2,
  relativeLuminanceFloorNits: 0.01,
  highlightHeadroom: 0.05,
  monotonicTolerance: 1 / 255,
  highlightSignalStep: 0.025,
  earlyClipSignal: 254.5 / 255,
  minimumNeutralLevels: 8,
  gamutDeltaEP95: 3,
  gamutDeltaEMax: 8,
};

const pqEncode = (nits: number) => {
  const p = (Math.max(nits, 0) / 10000) ** (2610 / 16384);
  return ((3424 / 4096 + (2413 / 128) * p) / (1 + (2392 / 128) * p)) ** (2523 / 32);
};
/** BT.2124 Delta E ITP between two sRGB signals. */
function deltaEItp(a: Triple, b: Triple) {
  const itp = (signal: Triple) => {
    const [r, g, b_] = apply(
      xyzToRec2020,
      apply(srgbToXyz, signal.map((v) => sdrWhiteNits * srgbDecode(v)) as unknown as Triple)
    );
    const l = pqEncode((1688 * r + 2146 * g + 262 * b_) / 4096);
    const m = pqEncode((683 * r + 2951 * g + 462 * b_) / 4096);
    const s = pqEncode((99 * r + 309 * g + 3688 * b_) / 4096);
    return [
      0.5 * l + 0.5 * m,
      (3305 * l - 6806.5 * m + 3501.5 * s) / 4096,
      (17933 * l - 17390 * m - 543 * s) / 4096,
    ] as const;
  };
  const [i1, t1, p1] = itp(a);
  const [i2, t2, p2] = itp(b);
  return 720 * Math.hypot(i1 - i2, t1 - t2, p1 - p2);
}

export interface ToneMapResult {
  readonly failures: string[];
  readonly measurements: Record<string, Summary | number>;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((x, y) => x - y);
  const middle = (sorted.length - 1) / 2;
  return ((sorted[Math.floor(middle)] ?? 0) + (sorted[Math.ceil(middle)] ?? 0)) / 2;
};

/** Checks opaque pixels of SDR output against the tone policy and, for colors that are not
 * neutral, against the independent reference. `source` is display light in cd/m2 and `output`
 * and `reference` are sRGB signals, all at the same geometry. */
export function evaluateSdrToneMap(
  source: Raster,
  output: Raster,
  gamut: Gamut,
  reference: Raster
): ToneMapResult {
  const failures: string[] = [];
  const measurements: Record<string, Summary | number> = {};
  const luma = toXyz[gamut][1];
  const srgbLuma = srgbToXyz[1];
  const white: { signal: number; spread: number }[] = [];
  const retention = { shadow: [] as number[], midtone: [] as number[] };
  const levels = new Map<number, number[]>();
  const gamutErrors: number[] = [];
  const exposure = (sdrWhiteNits * srgbDecode(tone.whiteSignal)) / 203;
  for (let i = 0; i < source.data.length; i += 4) {
    if ((source.data[i + 3] ?? 0) < 0.99) continue;
    const rgb = [source.data[i] ?? 0, source.data[i + 1] ?? 0, source.data[i + 2] ?? 0] as const;
    const out = [output.data[i] ?? 0, output.data[i + 1] ?? 0, output.data[i + 2] ?? 0] as const;
    const y = luma[0] * rgb[0] + luma[1] * rgb[1] + luma[2] * rgb[2];
    const mean = (rgb[0] + rgb[1] + rgb[2]) / 3;
    const neutral = Math.max(...rgb) - Math.min(...rgb) <= Math.max(0.01, mean * 0.005);
    if (!neutral) {
      const ref = [
        reference.data[i] ?? 0,
        reference.data[i + 1] ?? 0,
        reference.data[i + 2] ?? 0,
      ] as const;
      gamutErrors.push(deltaEItp(ref, out));
      continue;
    }
    const signal = (out[0] + out[1] + out[2]) / 3;
    const outY =
      sdrWhiteNits *
      (srgbLuma[0] * srgbDecode(out[0]) +
        srgbLuma[1] * srgbDecode(out[1]) +
        srgbLuma[2] * srgbDecode(out[2]));
    if (Math.abs(y - 203) <= tone.whiteProbeToleranceNits)
      white.push({ signal, spread: Math.max(...out) - Math.min(...out) });
    const expected = y * exposure;
    const relative =
      Math.abs(outY - expected) / Math.max(expected, tone.relativeLuminanceFloorNits);
    if (y > 0 && y <= 10) retention.shadow.push(relative);
    if (y > 10 && y <= 100) retention.midtone.push(relative);
    // Repeated neutral patches and rows must not weight an otherwise sparse ramp.
    const level = Math.round(y * 1e6) / 1e6;
    levels.set(level, [...(levels.get(level) ?? []), signal]);
  }

  let whiteMedian = tone.whiteSignal;
  if (white.length === 0) failures.push('ordinary_white_probe_missing');
  else {
    const signals = white.map((probe) => probe.signal);
    whiteMedian = median(signals);
    measurements.ordinaryWhiteSignal = summarize(signals);
    if (signals.some((s) => Math.abs(s - tone.whiteSignal) > tone.whiteSignalTolerance))
      failures.push('ordinary_white_signal');
    if (white.some((probe) => probe.spread > 2 / 255)) failures.push('ordinary_white_cast');
  }
  for (const name of ['shadow', 'midtone'] as const) {
    if (retention[name].length === 0) {
      failures.push(`${name}_probe_missing`);
      continue;
    }
    const summary = summarize(retention[name]);
    measurements[`${name}RelativeLuminanceError`] = summary;
    if (summary.p95 > tone[`${name}RelativeP95`]) failures.push(`${name}_retention`);
  }
  const ordered = [...levels.entries()].sort(([x], [y]) => x - y);
  const signals = ordered.map(([, values]) => median(values));
  const steps = signals.slice(1).map((value, index) => value - (signals[index] ?? 0));
  measurements.neutralLevels = ordered.length;
  // How far the signal steps back down along the ramp at worst; zero for a ramp that never does.
  measurements.largestNeutralReversal = Math.max(0, ...steps.map((step) => -step));
  if (ordered.length < tone.minimumNeutralLevels) failures.push('neutral_ramp_insufficient');
  if (steps.length > 0 && Math.min(...steps) < -tone.monotonicTolerance)
    failures.push('neutral_ramp_reversal');
  const highlights = signals.filter((_, index) => (ordered[index]?.[0] ?? 0) > 205);
  if (highlights.length < 4) failures.push('highlight_probe_missing');
  else {
    const highlightSteps = highlights
      .slice(1)
      .map((value, index) => value - (highlights[index] ?? 0));
    const headroom = (highlights[highlights.length - 1] ?? 0) - whiteMedian;
    measurements.highlightHeadroom = headroom;
    measurements.maximumHighlightSignalStep = Math.max(...highlightSteps);
    if (headroom < tone.highlightHeadroom) failures.push('highlight_headroom');
    if (Math.max(...highlightSteps) > tone.highlightSignalStep)
      failures.push('highlight_discontinuity');
    if (highlights.slice(0, -1).some((signal) => signal >= tone.earlyClipSignal))
      failures.push('highlight_clipping');
    // A flat plateau below encoded white also destroys highlight detail.
    if (highlightSteps.filter((step) => step > 0.25 / 255).length < 0.5 * highlightSteps.length)
      failures.push('highlight_flattening');
  }
  if (gamutErrors.length === 0) failures.push('gamut_mapping_probe_missing');
  else {
    const summary = summarize(gamutErrors);
    measurements.gamutReferenceDeltaE = summary;
    if (summary.p95 > tone.gamutDeltaEP95 || summary.max > tone.gamutDeltaEMax)
      failures.push('gamut_mapping_appearance');
  }
  return { failures, measurements };
}
