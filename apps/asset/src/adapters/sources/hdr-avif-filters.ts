import { cicpPrimaries, cicpTransfers, type HdrGamut, type HdrTransfer } from '../native/index.js';

/** Luminance weights of each gamut's red, green and blue primaries. */
const luma: Readonly<Record<HdrGamut, readonly [number, number, number]>> = {
  rec2020: [0.2627002120112671, 0.6779980715188708, 0.059301716469862],
  p3: [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
};
/** Linear light is normalized to the PQ peak so the whole PQ domain stays within float range. */
const normalizationNits = 10000;
/** BT.2100 HLG reference display: 1000 cd/m2 with a system gamma of 1.2. */
const hlgPeakNits = 1000;
const channels = ['r', 'g', 'b'] as const;

const geq = (expression: (channel: string) => string, alpha: boolean) =>
  `geq=${channels.map((channel) => `${channel}='${expression(channel)}'`).join(':')}${
    alpha ? ":a='alpha(X,Y)'" : ''
  }`;

const luminance = (gamut: HdrGamut) =>
  luma[gamut].map((weight, index) => `${weight}*${channels[index]}(X,Y)`).join('+');

/** zimg applies the HLG system gamma to each channel. BT.2100 couples it to luminance, so the
 * display transform runs as explicit float expressions instead. */
function hlgToLinear(gamut: HdrGamut, alpha: boolean, unitNits: number) {
  const inverse = geq(
    (c) =>
      `if(lte(${c}(X,Y),0.5),${c}(X,Y)*${c}(X,Y)/3,(exp((${c}(X,Y)-0.55991073)/0.17883277)+0.28466892)/12)`,
    alpha
  );
  const scale = hlgPeakNits / unitNits;
  const ootf = geq((c) => `${c}(X,Y)*pow(max(${luminance(gamut)},0),0.2)*${scale}`, alpha);
  return `${inverse},${ootf}`;
}

function linearToHlg(gamut: HdrGamut, alpha: boolean) {
  const scale = normalizationNits / hlgPeakNits;
  const scene = geq(
    (c) => `${c}(X,Y)*${scale}/pow(max((${luminance(gamut)})*${scale},1e-30),1/6)`,
    alpha
  );
  const oetf = geq(
    (c) =>
      `if(lte(${c}(X,Y),1/12),sqrt(max(3*${c}(X,Y),0)),0.17883277*log(max(12*${c}(X,Y)-0.28466892,1e-30))+0.55991073)`,
    alpha
  );
  return `${scene},${oetf}`;
}

interface HdrResizeGeometry {
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly width: number;
  readonly height: number;
  readonly framing: 'proportional' | 'cover' | 'fill';
  /** Whole decoded pixels to keep before resampling; `sourceWidth` and `sourceHeight` are
   * then the size of this region. */
  readonly region?: { readonly left: number; readonly top: number };
}

/** Cover scales the whole frame past the target before cropping its center, so filter taps at
 * the crop edge still read the Source pixels beside it. */
function scaledSize(geometry: HdrResizeGeometry) {
  const { sourceWidth, sourceHeight, width, height } = geometry;
  if (geometry.framing !== 'cover') return { width, height };
  const scale = Math.max(width / sourceWidth, height / sourceHeight);
  return {
    width: Math.max(width, Math.round(sourceWidth * scale)),
    height: Math.max(height, Math.round(sourceHeight * scale)),
  };
}

interface HdrResizeFilter extends HdrResizeGeometry {
  readonly transfer: HdrTransfer;
  readonly gamut: HdrGamut;
  readonly alpha: boolean;
}

/** The steps both HDR paths share. Straight samples are declared premultiplied wherever zimg
 * would otherwise associate color with alpha while it is still nonlinear; the association
 * happens explicitly in linear light. */
function linearLightSteps(filter: HdrResizeFilter, unitNits: number) {
  const { transfer, gamut, alpha } = filter;
  const primaries = cicpPrimaries[gamut];
  const code = cicpTransfers[transfer];
  const planar = alpha ? 'gbrap' : 'gbrp';
  const declare = (mode: 'premultiplied' | 'straight') =>
    alpha ? `,setparams=alpha_mode=${mode}` : '';
  const float = `format=${planar}f32le${alpha ? ':alpha_modes=premultiplied' : ''}`;
  const base = `primariesin=${primaries}:primaries=${primaries}:matrixin=0:matrix=0:rangein=full:range=full:npl=${unitNits}:agamma=0`;
  const linearize =
    transfer === 'hlg'
      ? `zscale=${base}:transferin=${code}:transfer=${code},${float}${declare('straight')},${hlgToLinear(gamut, alpha, unitNits)},setparams=color_trc=linear`
      : `zscale=${base}:transferin=${code}:transfer=linear,${float}${declare('straight')}`;
  const scaled = scaledSize(filter);
  const crop =
    filter.framing === 'cover' ? `,crop=${filter.width}:${filter.height}:(iw-ow)/2:(ih-oh)/2` : '';
  const resample = `zscale=w=${scaled.width}:h=${scaled.height}:filter=bilinear${crop},${float}`;
  const { region } = filter;
  const keep = region
    ? `,crop=${filter.sourceWidth}:${filter.sourceHeight}:${region.left}:${region.top}`
    : '';
  return {
    base,
    code,
    /** From the decoded picture to resampled straight float light, one unit per `unitNits`. */
    resampled: [
      `[0:v]format=${planar}16le${keep}${declare('premultiplied')}`,
      linearize,
      ...(alpha ? ['premultiply=inplace=1,setparams=alpha_mode=premultiplied'] : []),
      resample,
      ...(alpha ? ['unpremultiply=inplace=1,setparams=alpha_mode=premultiplied'] : []),
    ],
    /** From an encoded float signal to the 16-bit picture the encoder reads. */
    output: alpha
      ? 'format=gbrap16le:alpha_modes=premultiplied,setparams=alpha_mode=straight,format=rgba64be:alpha_modes=straight[out]'
      : 'format=gbrp16le,format=rgb48be[out]',
    /** The same in 8 bits. zimg rounds each sample to the nearest code without dithering. */
    output8: alpha
      ? 'format=gbrap:alpha_modes=premultiplied,setparams=alpha_mode=straight,format=rgba:alpha_modes=straight[out]'
      : 'format=gbrp,format=rgb24[out]',
  };
}

/** The FFmpeg filter graph of the same-transfer HDR path: decode the transfer to display-linear
 * float light, resample premultiplied color with a non-negative triangle filter that cannot ring
 * around highlights, and encode the same transfer again. Labels: `[0:v]` in and `[out]`
 * out. */
export function hdrResizeFilterGraph(filter: HdrResizeFilter): string {
  const { transfer, gamut, alpha } = filter;
  const { base, code, resampled, output } = linearLightSteps(filter, normalizationNits);
  const encode =
    transfer === 'hlg'
      ? `${linearToHlg(gamut, alpha)},setparams=color_trc=${code},zscale=${base}:transferin=${code}:transfer=${code}`
      : `zscale=${base}:transferin=linear:transfer=${code}`;
  return [...resampled, encode, output].join(',');
}

/** The one fixed SDR grade: how far ordinary white is lifted, where the Mobius shoulder starts,
 * the light that reaches encoded white, and the headroom kept for rounding. Brighter light
 * clips. */
const sdrGrade = { exposure: 1.1, knee: 0.6, peakNits: 1000, outputScale: 0.99 } as const;
/** Linear light of the 0.90 sRGB signal that 203 cd/m2 reference white is anchored to. */
const sdrWhiteLinear = ((0.9 + 0.055) / 1.055) ** 2.4;

/** How the SDR grade is written: the transfer code point its samples are encoded with and the
 * depth of the picture handed to the encoder. Eight bits of the sRGB transfer cannot hold the
 * near-black tones of the grade; a pure 2.2 power spends more codes there. */
export interface SdrCoding {
  readonly transfer: 13 | 4;
  readonly bits: 8 | 16;
}
export const sdrCodings = {
  srgb16: { transfer: 13, bits: 16 },
  gamma22in8: { transfer: 4, bits: 8 },
} as const satisfies Record<string, SdrCoding>;

/** The FFmpeg filter graph of the HDR to SDR path: resample as the same-transfer path does, map
 * tones with a Mobius curve that is linear below its knee, convert the primaries to sRGB and
 * clip what falls outside it, then encode the sRGB transfer. Every picture gets the same grade;
 * nothing adapts to its content. */
export function hdrToSdrFilterGraph(
  filter: HdrResizeFilter,
  coding: SdrCoding = sdrCodings.srgb16
): string {
  const { exposure, knee, peakNits, outputScale } = sdrGrade;
  const unitNits = 203 / (sdrWhiteLinear * exposure);
  const steps = linearLightSteps(filter, unitNits);
  const { resampled } = steps;
  const output = coding.bits === 8 ? steps.output8 : steps.output;
  const scale = ['rr', 'gg', 'bb'].map((channel) => `${channel}=${outputScale}`).join(':');
  return [
    ...resampled,
    `tonemap=mobius:param=${knee}:desat=0:peak=${peakNits / unitNits}`,
    `colorchannelmixer=${scale}`,
    `zscale=primariesin=${cicpPrimaries[filter.gamut]}:primaries=1:transferin=linear:transfer=${coding.transfer}:dither=none:matrixin=0:matrix=0:rangein=full:range=full:agamma=0`,
    output,
  ].join(',');
}
