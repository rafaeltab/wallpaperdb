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

// Bound local GIF source files independently of the saved picture's byte limit.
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

/** A square part of a picture, as fractions of its displayed width and height. */
export interface PictureRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What the editor accepts: the pictures it edits itself, and those that Asset crops. */
export interface PictureSelectionPolicy {
  acceptedSourceFormats: string[];
  /** Asset's current limits for a picture it still has to crop. */
  temporaryInput: {
    readonly models: readonly HdrPictureModel[];
    readonly formats: readonly string[];
    readonly maxBytes: number;
    readonly maxPixels: number;
    /** An animation also has to stay within these, over all its frames. */
    readonly animation: { readonly maxFrames: number; readonly maxPixels: number };
  };
}

/** Asset's current limits, combined with what the local editor can read and write. */
export interface PicturePolicy extends PictureEncodingPolicy, PictureSelectionPolicy {}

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

interface OpenPicture<Bytes> extends PictureDimensions {
  preview: Bytes;
  dispose: () => void;
}

/** A picture the browser crops and encodes itself. */
export interface LocalPictureSource<Bytes> extends OpenPicture<Bytes> {
  process: (
    crop: PictureCrop,
    policy: PictureEncodingPolicy,
    signal: AbortSignal
  ) => Promise<Bytes>;
}

/** An HDR picture the browser only frames. Asset crops the original. */
export interface FramedPictureSource<Bytes> extends OpenPicture<Bytes> {
  original: Bytes;
}

/** The editing session owns a decoded source until replacement or closure. */
export type PictureSource<Bytes> = LocalPictureSource<Bytes> | FramedPictureSource<Bytes>;

/** An HDR picture that Asset can learn to crop without losing its HDR. */
export type HdrPictureModel =
  | 'pq-avif'
  | 'hlg-avif'
  | 'animated-pq-avif'
  | 'android-gain-map-jpeg'
  | 'old-apple-gain-map-jpeg'
  | 'new-apple-gain-map-jpeg';

/** What a chosen file's own metadata says, read without decoding it. */
export type RecognizedPicture =
  | { readonly kind: 'sdr' }
  | { readonly kind: 'hdr'; readonly model: HdrPictureModel }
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
  /** Decodes an HDR picture only to frame it. */
  openHdrSource: (
    file: Input,
    signal: AbortSignal,
    limits: PictureSelectionPolicy['temporaryInput']
  ) => Promise<PictureSource<Bytes>>;
  previews: { create: (preview: Bytes) => string; release: (url: string) => void };
}

/** The finished picture, or an original with the region that Asset has to crop from it. */
export interface EditedPicture<Bytes> {
  readonly picture: Bytes;
  readonly region?: PictureRegion;
}

export type PictureCommand<Bytes> =
  | ({
      action: 'upload';
      expectedVersion: number;
      asset: PictureAsset | null;
    } & EditedPicture<Bytes>)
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
