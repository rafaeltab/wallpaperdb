import type {
  ProfileCommandAvailability,
  ProfileQueryOwnership,
} from '@/features/profile-management';

export interface PictureDimensions {
  width: number;
  height: number;
}

/** GIF composition uses User's advertised decoded resource bounds. */
export interface PictureDecodedLimits {
  readonly maxPixels: number;
  readonly maxDecodedBytes: number;
}

// Match Ingestor's image source limit, independently of the saved picture's limit.
export const pictureGifSourceByteLimit = 50 * 1024 * 1024;

/** Coordinates are in the oriented source, independent of preview/display size. */
export interface PictureCrop {
  x: number;
  y: number;
  size: number;
  zoom: number;
  maxZoom: number;
  lowResolution: boolean;
}

/** Asset's current limits, combined with what the local editor can read and write. */
export interface PicturePolicy extends PictureEncodingPolicy {
  acceptedSourceFormats: string[];
  maxTemporaryInputBytes: number;
}

/** The saved Asset an edit replaces. The revision tells whether another save came first. */
export interface PictureAsset {
  readonly assetId: string;
  readonly sourceSetRevision: string;
}

export interface PictureEncodingPolicy {
  output: PictureDimensions & { mimeType: 'image/webp'; colorSpace: 'srgb' };
  maxOutputBytes: number;
  /** Asset cannot display an animation with more frames. */
  animation: { available: boolean; maxFrames: number };
  encoding: { staticQuality: number; animationQuality: number };
}

/** The editing session owns a decoded source until replacement or closure. */
export interface PictureSource<Bytes> extends PictureDimensions {
  preview: Bytes;
  process: (
    crop: PictureCrop,
    policy: PictureEncodingPolicy,
    signal: AbortSignal
  ) => Promise<Bytes>;
  dispose: () => void;
}

/** An HDR picture that Asset can learn to crop without losing its HDR. */
export type HdrPictureModel =
  | 'pq-avif'
  | 'hlg-avif'
  | 'animated-pq-avif'
  | 'android-gain-map-jpeg'
  | 'old-apple-gain-map-jpeg'
  | 'new-apple-gain-map-jpeg';

/** What a chosen file says about itself, read without decoding it. */
export type RecognizedPicture =
  /** Nothing in the file signals HDR. */
  | { readonly kind: 'sdr' }
  | { readonly kind: 'hdr'; readonly model: HdrPictureModel }
  /** `unclear` means that its HDR signals are damaged or contradict each other. */
  | { readonly kind: 'refused'; readonly reason: 'unsupported-hdr' | 'heic' | 'unclear' };

export interface PictureSelection<Input, Bytes> {
  file: Input;
  expectedVersion: number | null;
  asset: PictureAsset | null;
  source: PictureSource<Bytes> | null;
  crop: PictureCrop | null;
  previewUrl: string | null;
}

export interface PictureEditorProfile {
  version: number;
  /** Null when a save has to attach a new Asset. */
  asset: PictureAsset | null;
  limits: PictureDecodedLimits;
}

export interface PictureEditorDependencies<Input, Bytes> {
  createOperation: () => { signal: AbortSignal; abort: () => void };
  ownership: ProfileQueryOwnership;
  availability: ProfileCommandAvailability;
  /** Abandons the save when aborted, until it calls `onCommit`. */
  save: (
    command: PictureCommand<Bytes>,
    options: { signal: AbortSignal; onCommit: () => void }
  ) => Promise<PictureSaveResult>;
  /** Only an edit needs `asset`, which can fail or hang while Asset is down. */
  refresh: () => Promise<{ version: number; asset: Promise<PictureAsset | null> }>;
  notify: (message: string) => void;
  recognize: (file: Input, signal: AbortSignal) => Promise<RecognizedPicture>;
  /** Reads an SDR picture. It would turn an HDR one into SDR. */
  openSource: (
    file: Input,
    signal: AbortSignal,
    limits: PictureDecodedLimits
  ) => Promise<PictureSource<Bytes>>;
  previews: { create: (preview: Bytes) => string; release: (url: string) => void };
}

export type PictureCommand<Bytes> =
  | { action: 'upload'; picture: Bytes; expectedVersion: number; asset: PictureAsset | null }
  | { action: 'remove'; expectedVersion: number };

export type PictureSaveResult =
  | { success: true }
  | { success: false; cancelled: true }
  | { success: false; error: { message: string; versionConflict?: boolean } };

export interface PictureEditorSnapshot<Input, Bytes> {
  open: boolean;
  removeVersion: number | null;
  selection: PictureSelection<Input, Bytes> | null;
  processing: boolean;
  /** Whether `cancel` still stops the save in progress. */
  saveCancellable: boolean;
  error: string | null;
  /** Why the last chosen file was not opened. An open edit is unaffected. */
  refusal: string | null;
  recovery: 'required' | 'review' | null;
}

export interface PictureFile {
  name: string;
  type: string;
  size: number;
}
