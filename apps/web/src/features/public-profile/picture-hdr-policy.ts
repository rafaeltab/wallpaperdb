export type HdrBrowserFamily = 'chrome' | 'edge' | 'safari' | 'firefox' | 'other';
export type HdrOperatingSystem =
  | 'macos'
  | 'ipados'
  | 'ios'
  | 'windows'
  | 'android'
  | 'linux'
  | 'other';
export type HdrPictureFormat = 'avif' | 'jpg' | 'png' | 'webp';
export type HdrPictureMotion = 'static' | 'animated';
export type HdrPictureGamut = 'srgb' | 'p3' | 'rec2020';

export interface ProfilePictureHdr {
  readonly format: HdrPictureFormat;
  readonly motion: HdrPictureMotion;
  readonly gamut: HdrPictureGamut;
}

export interface PictureDisplayEnvironment {
  readonly browser: HdrBrowserFamily;
  readonly os: HdrOperatingSystem;
  /** True only when the display reports high dynamic range (`dynamic-range: high`).
   * Screen density (1x/2x/3x) is never read and never implies HDR. */
  readonly dynamicRangeHigh: boolean;
}

export interface AcceptedHdrPicturePath {
  readonly browser: HdrBrowserFamily;
  readonly os: HdrOperatingSystem;
  readonly format: HdrPictureFormat;
  /** Still ('static') and animated ('animated') HDR are accepted independently. */
  readonly motion: HdrPictureMotion;
}

export interface PictureHdrPolicy {
  readonly accepted: readonly AcceptedHdrPicturePath[];
}

/** Browser, operating system, format, and motion combinations accepted for HDR Profile pictures.
 * Empty by default until #463's physical-screen checks populate the accepted list. */
export const defaultPictureHdrPolicy: PictureHdrPolicy = {
  accepted: [],
};

const browsers: readonly HdrBrowserFamily[] = ['chrome', 'edge', 'safari', 'firefox', 'other'];
const operatingSystems: readonly HdrOperatingSystem[] = [
  'macos',
  'ipados',
  'ios',
  'windows',
  'android',
  'linux',
  'other',
];
const formats: readonly HdrPictureFormat[] = ['avif', 'jpg', 'png', 'webp'];
const motions: readonly HdrPictureMotion[] = ['static', 'animated'];
const gamuts: readonly HdrPictureGamut[] = ['srgb', 'p3', 'rec2020'];

function matchLiteral<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  if (typeof value !== 'string') return undefined;
  const lowered = value.toLowerCase();
  return allowed.find((candidate) => candidate === lowered);
}

/** Normalizes GraphQL enum values or User API lowercase facts into a canonical HDR descriptor. */
export function normalizeProfilePictureHdr(
  raw:
    | { readonly format: string; readonly motion: string; readonly gamut: string }
    | null
    | undefined
): ProfilePictureHdr | null {
  if (!raw) return null;
  const format = matchLiteral(formats, raw.format);
  const motion = matchLiteral(motions, raw.motion);
  const gamut = matchLiteral(gamuts, raw.gamut);
  return format && motion && gamut ? { format, motion, gamut } : null;
}

function detectOperatingSystem(userAgent: string, maxTouchPoints: number): HdrOperatingSystem {
  if (/Android/i.test(userAgent)) return 'android';
  if (/iPhone|iPod/i.test(userAgent)) return 'ios';
  if (/iPad/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1))
    return 'ipados';
  if (/Macintosh|Mac OS X/i.test(userAgent)) return 'macos';
  if (/Windows/i.test(userAgent)) return 'windows';
  if (/Linux|X11/i.test(userAgent)) return 'linux';
  return 'other';
}

function detectBrowserFamily(userAgent: string): HdrBrowserFamily {
  if (/Firefox\/|FxiOS\//i.test(userAgent)) return 'firefox';
  if (/Edg\/|EdgA\/|EdgiOS\//i.test(userAgent)) return 'edge';
  if (/OPR\/|Opera|SamsungBrowser\/|UCBrowser\/|Vivaldi\//i.test(userAgent)) return 'other';
  if (/Chrome\/|CriOS\/|HeadlessChrome\//i.test(userAgent)) return 'chrome';
  if (/Safari\//i.test(userAgent) && !/; wv\)/i.test(userAgent)) return 'safari';
  return 'other';
}

export function detectPictureDisplayEnvironment(input: {
  readonly userAgent: string;
  readonly maxTouchPoints?: number;
  readonly dynamicRangeHigh: boolean;
}): PictureDisplayEnvironment {
  return {
    browser: detectBrowserFamily(input.userAgent),
    os: detectOperatingSystem(input.userAgent, input.maxTouchPoints ?? 0),
    dynamicRangeHigh: input.dynamicRangeHigh,
  };
}

function parseAcceptedEntry(entry: unknown): AcceptedHdrPicturePath | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const record = Object.fromEntries(Object.entries(entry));
  const browser = matchLiteral(browsers, record.browser);
  const os = matchLiteral(operatingSystems, record.os);
  const format = matchLiteral(formats, record.format);
  const motion = matchLiteral(motions, record.motion);
  return browser && os && format && motion ? { browser, os, format, motion } : undefined;
}

/** Validates an external HDR policy object; returns undefined when malformed. */
export function parsePictureHdrPolicy(value: unknown): PictureHdrPolicy | undefined {
  if (typeof value !== 'object' || value === null || !('accepted' in value)) return undefined;
  const accepted = Object.fromEntries(Object.entries(value)).accepted;
  if (!Array.isArray(accepted)) return undefined;
  const parsed: AcceptedHdrPicturePath[] = [];
  for (const item of accepted) {
    const entry = parseAcceptedEntry(item);
    if (!entry) return undefined;
    parsed.push(entry);
  }
  return { accepted: parsed };
}

/** Decides whether this Profile picture should be requested in HDR for the current display. */
export function acceptsHdrProfilePicture(
  hdr: ProfilePictureHdr | null | undefined,
  environment: PictureDisplayEnvironment,
  policy: PictureHdrPolicy = defaultPictureHdrPolicy
): hdr is ProfilePictureHdr {
  if (!hdr || !environment.dynamicRangeHigh) return false;
  return policy.accepted.some(
    (entry) =>
      entry.browser === environment.browser &&
      entry.os === environment.os &&
      entry.format === hdr.format &&
      entry.motion === hdr.motion
  );
}
