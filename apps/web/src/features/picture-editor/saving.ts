import type { EditedPicture, PictureAsset, PictureRegion } from './contract';

export interface PictureAttachment {
  readonly attachmentId: string;
  readonly state:
    | 'creating-asset'
    | 'awaiting-source'
    | 'accepting-source'
    | 'attached'
    | 'cancelled'
    | 'conflicted'
    | 'abandoned'
    | 'failed';
  readonly assetId: string | null;
}

export interface PictureCandidate {
  readonly candidateId: string;
  readonly status:
    | 'awaiting-bytes'
    | 'inspecting'
    | 'awaiting-crop'
    | 'ready'
    | 'accepting'
    | 'accepted'
    | 'rejected'
    | 'cancelled';
  /** Why Asset rejected the picture. */
  readonly reason?: string;
}

export interface PictureSourceIntent {
  readonly operation: 'add' | 'replace-set';
  readonly expectedSourceSetRevision: string;
}

/** `conflict`: another save or removal came first. `candidates-full`: too many unfinished saves.
 * `rejected`: Asset refuses the picture itself. */
export class PictureSaveError extends Error {
  readonly kind: 'conflict' | 'candidates-full' | 'missing' | 'rejected' | 'unavailable';
  constructor(kind: PictureSaveError['kind'], message: string) {
    super(message);
    this.name = 'PictureSaveError';
    this.kind = kind;
  }
}

/** Requests fail with a `PictureSaveError`. */
export interface PictureSavingApi<Bytes> {
  readonly identifier: () => string;
  readonly begin: (key: string, expectedVersion: number) => Promise<PictureAttachment>;
  readonly attachment: (id: string) => Promise<PictureAttachment>;
  readonly expectSource: (
    id: string,
    source: { readonly candidateId: string; readonly intentId: string }
  ) => Promise<void>;
  /** Stops an attachment, unless User already attached it. */
  readonly abandon: (id: string) => Promise<'abandoned' | 'attached'>;
  readonly propose: (
    assetId: string,
    key: string,
    intent: PictureSourceIntent
  ) => Promise<PictureCandidate>;
  readonly candidate: (assetId: string, id: string) => Promise<PictureCandidate>;
  readonly pendingCandidates: (assetId: string) => Promise<readonly string[]>;
  readonly upload: (
    assetId: string,
    id: string,
    picture: Bytes,
    signal: AbortSignal
  ) => Promise<PictureCandidate>;
  /** Sends a picture that Asset has to crop before it can be saved. */
  readonly uploadOriginal: (
    assetId: string,
    id: string,
    original: Bytes,
    signal: AbortSignal
  ) => Promise<PictureCandidate>;
  readonly crop: (
    assetId: string,
    id: string,
    region: PictureRegion,
    signal: AbortSignal
  ) => Promise<PictureCandidate>;
  readonly accept: (
    assetId: string,
    id: string,
    intent: PictureSourceIntent,
    intentId: string
  ) => Promise<PictureCandidate>;
  /** Stops a candidate, unless Asset already accepted it. */
  readonly withdraw: (assetId: string, id: string) => Promise<'withdrawn' | 'accepted'>;
  readonly wait: () => Promise<void>;
}

interface SaveOptions {
  readonly signal: AbortSignal;
  /** Called once, right before the picture may become the saved one. */
  readonly onCommit: () => void;
}

const maximumPolls = 60;

async function pollWhile<T>(
  api: Pick<PictureSavingApi<never>, 'wait'>,
  value: T,
  pending: (value: T) => boolean,
  read: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  let latest = value;
  for (let polls = 0; polls < maximumPolls && pending(latest); polls++) {
    signal?.throwIfAborted();
    await api.wait();
    latest = await read();
  }
  signal?.throwIfAborted();
  return latest;
}

function rejectedPicture(reason: string | undefined): PictureSaveError {
  switch (reason) {
    case 'encoded-size-limit':
      return new PictureSaveError(
        'rejected',
        'This crop is too large to save. Your edit is still here. Zoom in further, use a shorter or less detailed animation, or choose another picture.'
      );
    case 'invalid-image':
      return new PictureSaveError(
        'rejected',
        'This picture is damaged and cannot be saved. Choose another picture.'
      );
    case 'geometry-limit':
      return new PictureSaveError(
        'rejected',
        'This picture is too large or its animation is too long to process. Your edit is still here. Choose a smaller or shorter picture.'
      );
    case 'unsupported-source-model':
      return new PictureSaveError(
        'rejected',
        'The format or HDR data of this picture is not supported, so it cannot be saved. Choose another picture.'
      );
    case 'candidate-expired':
    case 'temporary-input-expired':
      return new PictureSaveError(
        'unavailable',
        'Saving took too long. Your edit is still here. Try again.'
      );
    default:
      return new PictureSaveError(
        'rejected',
        'This picture does not meet the current picture rules. Try again to use the latest rules.'
      );
  }
}

function unusableCandidate(candidate: PictureCandidate): PictureSaveError {
  switch (candidate.status) {
    case 'rejected':
      return rejectedPicture(candidate.reason);
    case 'cancelled':
      return new PictureSaveError('unavailable', 'A newer picture save replaced this one.');
    default:
      return new PictureSaveError(
        'unavailable',
        'Your picture was not checked in time. Try again.'
      );
  }
}

/** Sends the picture, and lets Asset crop it when the browser could not. */
async function sendPicture<Bytes>(
  api: PictureSavingApi<Bytes>,
  assetId: string,
  candidateId: string,
  { picture, region }: EditedPicture<Bytes>,
  signal: AbortSignal
): Promise<PictureCandidate> {
  const inspected = await pollWhile(
    api,
    region
      ? await api.uploadOriginal(assetId, candidateId, picture, signal)
      : await api.upload(assetId, candidateId, picture, signal),
    ({ status }) => status === 'inspecting',
    () => api.candidate(assetId, candidateId),
    signal
  );
  return region && inspected.status === 'awaiting-crop'
    ? api.crop(assetId, candidateId, region, signal)
    : inspected;
}

/** Uploads the picture. The saved picture stays the same until the candidate is accepted. */
async function prepareCandidate<Bytes>(
  api: PictureSavingApi<Bytes>,
  assetId: string,
  intent: PictureSourceIntent,
  picture: EditedPicture<Bytes>,
  signal: AbortSignal
): Promise<string> {
  const { candidateId } = await proposeCandidate(api, assetId, intent);
  try {
    signal.throwIfAborted();
    const prepared = await sendPicture(api, assetId, candidateId, picture, signal);
    signal.throwIfAborted();
    if (prepared.status !== 'ready') throw unusableCandidate(prepared);
    return candidateId;
  } catch (cause) {
    await quietly(api.withdraw(assetId, candidateId));
    throw cause;
  }
}

async function proposeCandidate<Bytes>(
  api: PictureSavingApi<Bytes>,
  assetId: string,
  intent: PictureSourceIntent
): Promise<PictureCandidate> {
  const key = api.identifier();
  try {
    return await api.propose(assetId, key, intent);
  } catch (cause) {
    if (!(cause instanceof PictureSaveError && cause.kind === 'candidates-full')) throw cause;
    // A closed tab leaves its candidate behind for a day. The newest save wins instead.
    for (const id of await api.pendingCandidates(assetId)) await api.withdraw(assetId, id);
    return api.propose(assetId, key, intent);
  }
}

async function acceptCandidate<Bytes>(
  api: PictureSavingApi<Bytes>,
  assetId: string,
  candidateId: string,
  intent: PictureSourceIntent,
  intentId: string
): Promise<void> {
  try {
    const accepted = await pollWhile(
      api,
      await api.accept(assetId, candidateId, intent, intentId),
      ({ status }) => status === 'accepting' || status === 'inspecting',
      () => api.candidate(assetId, candidateId)
    );
    if (accepted.status !== 'accepted') throw unusableCandidate(accepted);
  } catch (cause) {
    // A lost response leaves the outcome open. Withdrawing settles it either way.
    if ((await quietly(api.withdraw(assetId, candidateId))) !== 'accepted') throw cause;
  }
}

async function quietly<T>(request: Promise<T>): Promise<T | undefined> {
  try {
    return await request;
  } catch {
    return undefined;
  }
}

function requireOpenAttachment(attachment: PictureAttachment): PictureAttachment {
  if (attachment.state === 'conflicted' || attachment.state === 'abandoned')
    throw new PictureSaveError('conflict', 'Your Profile changed before the picture was saved.');
  if (attachment.state === 'failed' || attachment.state === 'cancelled')
    throw new PictureSaveError('unavailable', 'Unable to add your picture. Try again.');
  return attachment;
}

async function attachPicture<Bytes>(
  api: PictureSavingApi<Bytes>,
  picture: EditedPicture<Bytes>,
  expectedVersion: number,
  { signal, onCommit }: SaveOptions
): Promise<string> {
  const started = await api.begin(api.identifier(), expectedVersion);
  const { attachmentId } = started;
  let assetId = started.assetId;
  try {
    const created = requireOpenAttachment(
      await pollWhile(
        api,
        started,
        ({ state }) => state === 'creating-asset',
        () => api.attachment(attachmentId),
        signal
      )
    );
    assetId = created.assetId;
    if (!assetId)
      throw new PictureSaveError('unavailable', 'Adding your picture takes too long. Try again.');
    const intent = { operation: 'add', expectedSourceSetRevision: '0' } as const;
    const candidateId = await prepareCandidate(api, assetId, intent, picture, signal);
    const intentId = api.identifier();
    // User must know the Source before Asset can confirm it.
    await api.expectSource(attachmentId, { candidateId, intentId });
    signal.throwIfAborted();
    onCommit();
    await acceptCandidate(api, assetId, candidateId, intent, intentId);
    const attached = requireOpenAttachment(
      await pollWhile(
        api,
        await api.attachment(attachmentId),
        ({ state }) => state === 'accepting-source',
        () => api.attachment(attachmentId)
      )
    );
    if (attached.state !== 'attached')
      throw new PictureSaveError(
        'unavailable',
        'Your picture was not confirmed in time. Try again.'
      );
    return assetId;
  } catch (cause) {
    // Also deletes the Asset, so an unfinished save leaves nothing behind.
    if ((await quietly(api.abandon(attachmentId))) === 'attached' && assetId) return assetId;
    throw cause;
  }
}

async function replacePicture<Bytes>(
  api: PictureSavingApi<Bytes>,
  picture: EditedPicture<Bytes>,
  { assetId, sourceSetRevision }: PictureAsset,
  { signal, onCommit }: SaveOptions
): Promise<string> {
  const intent = {
    operation: 'replace-set',
    expectedSourceSetRevision: sourceSetRevision,
  } as const;
  const candidateId = await prepareCandidate(api, assetId, intent, picture, signal);
  onCommit();
  await acceptCandidate(api, assetId, candidateId, intent, api.identifier());
  return assetId;
}

/** Saves an edited picture and returns its Asset once the picture is the saved one. A failed or
 * cancelled save leaves the previous picture in place. */
export function savePicture<Bytes>(
  api: PictureSavingApi<Bytes>,
  command: EditedPicture<Bytes> & {
    readonly expectedVersion: number;
    readonly asset: PictureAsset | null;
  },
  options: SaveOptions
): Promise<string> {
  return command.asset
    ? replacePicture(api, command, command.asset, options)
    : attachPicture(api, command, command.expectedVersion, options);
}
