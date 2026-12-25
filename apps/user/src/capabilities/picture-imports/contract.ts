import { Context, type Effect, Schema } from 'effect';

export class PictureImportUnavailable extends Schema.TaggedError<PictureImportUnavailable>()(
  'PictureImportUnavailable',
  { operation: Schema.String, cause: Schema.Defect() }
) {}

/** Downloads only trusted HTTPS destinations with bounded redirects, bytes and total duration. */
export interface PictureSource {
  download(
    url: string
  ): Effect.Effect<
    | { readonly _tag: 'Downloaded'; readonly bytes: Buffer }
    | { readonly _tag: 'Rejected'; readonly message: string },
    PictureImportUnavailable
  >;
}

export const PictureSource = Context.Service<PictureSource>(
  'wallpaperdb.user.picture-imports.PictureSource'
);

export interface PictureImportCursor {
  readonly profileId: string;
  readonly nextAttemptAt: Date;
}

export interface PictureImport {
  readonly profileId: string;
  readonly sourceUrl: string;
  readonly leaseToken: string;
  /** Attempts used before this claim. */
  readonly attempts: number;
}

/** Claims are leased, and a superseded lease changes nothing. */
export interface PictureImportStore {
  /** Returns at most 100 due jobs strictly after the cursor, ordered by
   * (nextAttemptAt, profileId). A short page terminates the current sweep. */
  due(
    now: Date,
    cursor?: PictureImportCursor
  ): Effect.Effect<readonly PictureImportCursor[], PictureImportUnavailable>;
  /** Uses up an attempt, so a job that stops its worker cannot run forever. */
  claim(
    profileId: string,
    now: Date,
    leaseDurationMs: number
  ): Effect.Effect<PictureImport | null, PictureImportUnavailable>;
  /** Releases the job until `at`. `retrying` tells the owner that something went wrong. */
  reschedule(
    job: PictureImport,
    next: { readonly at: Date; readonly attempts: number; readonly retrying: boolean }
  ): Effect.Effect<void, PictureImportUnavailable>;
  /** Completes the job, cancels its unfinished attachment and deletes that Asset, atomically. */
  end(job: PictureImport): Effect.Effect<void, PictureImportUnavailable>;
}

export const PictureImportStore = Context.Service<PictureImportStore>(
  'wallpaperdb.user.picture-imports.PictureImportStore'
);

export interface AssetPicture {
  readonly assetId: string;
  readonly profileId: string;
  /** Asset repeats it in its confirmation. */
  readonly intentId: string;
}

/** Adds the first Source of an Asset on its Owner's behalf. Repeating a step is harmless. */
export interface AssetPictures {
  /** `lasting` means that no other Asset would accept this picture either. */
  submit(
    target: AssetPicture,
    bytes: Buffer
  ): Effect.Effect<
    | { readonly _tag: 'Ready'; readonly candidateId: string }
    | { readonly _tag: 'Refused'; readonly lasting: boolean },
    PictureImportUnavailable
  >;
  accept(
    target: AssetPicture,
    candidateId: string
  ): Effect.Effect<'accepted' | 'refused', PictureImportUnavailable>;
}

export const AssetPictures = Context.Service<AssetPictures>(
  'wallpaperdb.user.picture-imports.AssetPictures'
);

/** Imports the picture a new user has at Clerk through the ordinary attachment workflow. */
export interface PictureImports {
  /** Takes one step of each due job. `failed` counts technical failures, also when a retry is
   * recorded. A failed discovery stays in the error channel: no job could be inspected. */
  run(isStopping?: () => boolean): Effect.Effect<{ failed: number }, PictureImportUnavailable>;
}

export const PictureImports = Context.Service<PictureImports>(
  'wallpaperdb.user.picture-imports.PictureImports'
);
