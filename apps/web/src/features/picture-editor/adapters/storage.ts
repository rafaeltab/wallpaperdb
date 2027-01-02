import { type Profile, userApi } from '@/lib/api/user';
import { browserUuid } from '@/lib/browser-uuid';
import {
  type EditedPicture,
  type HdrPictureModel,
  type PictureAsset,
  type PictureAttachment,
  type PictureCandidate,
  type PicturePolicy,
  PictureSaveError,
  type PictureSavingApi,
  savePicture,
} from '../index';

type TokenProvider = () => Promise<string | null>;

const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, '');
const assetUrl = withoutTrailingSlash(import.meta.env.VITE_ASSET_URL || '/asset');
const attachmentsUrl = `${withoutTrailingSlash(import.meta.env.VITE_USER_URL || '/user')}/profile/me/picture-attachments`;

/** What the local editor reads and how it encodes. Asset's policy sets the limits. */
const localEditor = {
  acceptedSourceFormats: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  encoding: { staticQuality: 85, animationQuality: 85 },
};

/** The HDR pictures this editor can frame, by the name Asset's policy gives them. */
const framedModels: Record<string, { model: HdrPictureModel; format: string }> = {
  'hdr-pq-avif': { model: 'pq-avif', format: 'image/avif' },
  'hdr-hlg-avif': { model: 'hlg-avif', format: 'image/avif' },
  'animated-hdr-pq-avif': { model: 'animated-pq-avif', format: 'image/avif' },
  'gain-map-iso-jpeg': { model: 'android-gain-map-jpeg', format: 'image/jpeg' },
  'gain-map-ultra-hdr-jpeg': { model: 'android-gain-map-jpeg', format: 'image/jpeg' },
  'gain-map-apple-maker-note-jpeg': { model: 'old-apple-gain-map-jpeg', format: 'image/jpeg' },
  'gain-map-apple-jpeg': { model: 'new-apple-gain-map-jpeg', format: 'image/jpeg' },
};

const attachmentStates: readonly PictureAttachment['state'][] = [
  'creating-asset',
  'awaiting-source',
  'accepting-source',
  'attached',
  'cancelled',
  'conflicted',
  'abandoned',
  'failed',
];
const candidateStatuses: readonly PictureCandidate['status'][] = [
  'awaiting-bytes',
  'inspecting',
  'awaiting-crop',
  'ready',
  'accepting',
  'accepted',
  'rejected',
  'cancelled',
];
const unfinished: readonly unknown[] = ['awaiting-bytes', 'inspecting', 'awaiting-crop', 'ready'];

function malformed(): PictureSaveError {
  return new PictureSaveError('unavailable', 'The picture service sent an unexpected response.');
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw malformed();
  return Object.fromEntries(Object.entries(value));
}

function positive(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw malformed();
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value) throw malformed();
  return value;
}

function known<T>(values: readonly T[], value: unknown): T {
  const found = values.find((candidate) => candidate === value);
  if (found === undefined) throw malformed();
  return found;
}

function attachment(value: unknown): PictureAttachment {
  const { attachmentId, state, assetId } = object(value);
  return {
    attachmentId: text(attachmentId),
    state: known(attachmentStates, state),
    assetId: assetId === null ? null : text(assetId),
  };
}

function candidate(value: unknown): PictureCandidate {
  const { candidateId, status, reason } = object(value);
  return {
    candidateId: text(candidateId),
    status: known(candidateStatuses, status),
    ...(typeof reason === 'string' ? { reason } : {}),
  };
}

function picturePolicy(value: unknown): PicturePolicy {
  const { policy, animation, temporaryInput: temporaryLimits } = object(value);
  const { admission, temporaryInput } = object(policy);
  const maxFrames = positive(object(animation).maxFrames);
  const maxPixels = positive(object(animation).maxPixels);
  const temporaryLimitsObject = object(temporaryLimits);
  const temporaryAnimation = object(temporaryLimitsObject.animation);
  const { squareSize, maxBytes, sourceModels } = object(admission);
  if (!Array.isArray(sourceModels) || !sourceModels.includes('sdr-webp')) throw malformed();
  const size = positive(squareSize);
  const framed = sourceModels.flatMap((model) =>
    typeof model === 'string' && Object.hasOwn(framedModels, model) ? [framedModels[model]] : []
  );
  return {
    ...localEditor,
    output: { width: size, height: size, mimeType: 'image/webp', colorSpace: 'srgb' },
    maxOutputBytes: positive(maxBytes),
    temporaryInput: {
      models: [...new Set(framed.map(({ model }) => model))],
      formats: [...new Set(framed.map(({ format }) => format))],
      maxBytes: positive(object(temporaryInput).maxBytes),
      maxPixels: positive(temporaryLimitsObject.maxPixels),
      maxGainMapPixels: positive(temporaryLimitsObject.maxGainMapPixels),
      animation: {
        maxFrames: positive(temporaryAnimation.maxFrames),
        maxPixels: positive(temporaryAnimation.maxPixels),
      },
    },
    animation: {
      available: sourceModels.includes('animated-sdr-webp'),
      maxFrames: Math.min(maxFrames, Math.floor(maxPixels / (size * size))),
    },
  };
}

const stopped = 'Saving stopped before it finished. Your edit is still here. Try again.';
/** Problems that end a save without saying anything about the picture. */
const interruptions: Record<string, string> = {
  'processing-busy':
    'Other pictures are being processed right now. Your edit is still here. Try again in a moment.',
  'processing-timeout':
    'This picture took too long to process. Your edit is still here. Choose a smaller picture or a shorter animation, or try again.',
  'candidate-not-ready': stopped,
  'candidate-expired': stopped,
};

function requestError(status: number, reason: string): PictureSaveError {
  if (status === 401)
    return new PictureSaveError('unavailable', 'Your session expired. Sign in again.');
  if (status === 408)
    return new PictureSaveError(
      'unavailable',
      'The connection was lost or is too slow. Your edit is still here. Try again.'
    );
  if (Object.hasOwn(interruptions, reason))
    return new PictureSaveError('unavailable', interruptions[reason]);
  if (status === 404)
    return new PictureSaveError('missing', 'Your saved picture is no longer available.');
  if (status === 409 && reason === 'candidate-count-limit')
    return new PictureSaveError('candidates-full', 'Another picture save is still in progress.');
  if (status === 409)
    return new PictureSaveError(
      'conflict',
      'Your saved picture changed before this one was saved.'
    );
  if (status === 413 || status === 422)
    return new PictureSaveError(
      'rejected',
      'This picture does not meet the current picture rules. Try again to use the latest rules.'
    );
  return new PictureSaveError(
    'unavailable',
    'The picture service is temporarily unavailable. Your edit is still here. Try again.'
  );
}

/** The last path segment of the problem type, such as `source-set-conflict`. */
async function problemReason(response: Response): Promise<string> {
  try {
    const { type } = object(await response.json());
    return typeof type === 'string' ? (/([^/]+?)(?:\.md)?$/.exec(type)?.[1] ?? '') : '';
  } catch {
    return '';
  }
}

async function request(
  tokenProvider: TokenProvider,
  url: string,
  init: Omit<RequestInit, 'body'> & { json?: unknown; bytes?: Blob } = {}
): Promise<unknown> {
  const { json, bytes, ...rest } = init;
  const token = await tokenProvider();
  if (!token) throw requestError(401, '');
  const headers = new Headers(rest.headers);
  headers.set('Accept', 'application/json');
  headers.set('Authorization', `Bearer ${token}`);
  if (json !== undefined) headers.set('Content-Type', 'application/json');
  if (bytes) headers.set('Content-Type', 'application/octet-stream');
  let response: Response;
  try {
    response = await fetch(url, {
      ...rest,
      headers,
      body: json === undefined ? bytes : JSON.stringify(json),
    });
  } catch (cause) {
    if (rest.signal?.aborted) throw cause;
    throw requestError(408, '');
  }
  if (!response.ok) throw requestError(response.status, await problemReason(response));
  return response.json();
}

const assetPath = (assetId: string) => `${assetUrl}/assets/${encodeURIComponent(assetId)}`;

function savingApi(tokenProvider: TokenProvider): PictureSavingApi<Blob> {
  const attachmentPath = (id: string) => `${attachmentsUrl}/${encodeURIComponent(id)}`;
  const candidatesPath = (assetId: string) => `${assetPath(assetId)}/source-candidates`;
  const candidatePath = (assetId: string, id: string) =>
    `${candidatesPath(assetId)}/${encodeURIComponent(id)}`;
  /** Stops unfinished work. The service refuses with a conflict once that work has finished. */
  const stop = async <Outcome>(url: string, stopped: Outcome, finished: Outcome) => {
    try {
      await request(tokenProvider, url, { method: 'DELETE' });
      return stopped;
    } catch (cause) {
      if (cause instanceof PictureSaveError && cause.kind === 'conflict') return finished;
      throw cause;
    }
  };
  const send = async (url: string, bytes: Blob, signal: AbortSignal) =>
    candidate(await request(tokenProvider, url, { method: 'PUT', bytes, signal }));
  return {
    identifier: browserUuid,
    begin: async (key, expectedVersion) =>
      attachment(
        await request(tokenProvider, attachmentsUrl, {
          method: 'POST',
          headers: { 'Idempotency-Key': key },
          json: { expectedVersion },
        })
      ),
    attachment: async (id) => attachment(await request(tokenProvider, attachmentPath(id))),
    expectSource: async (id, source) => {
      await request(tokenProvider, `${attachmentPath(id)}/first-source`, {
        method: 'PUT',
        json: source,
      });
    },
    abandon: (id) => stop<'abandoned' | 'attached'>(attachmentPath(id), 'abandoned', 'attached'),
    propose: async (assetId, key, intent) =>
      candidate(
        await request(tokenProvider, candidatesPath(assetId), {
          method: 'POST',
          headers: { 'Idempotency-Key': key },
          json: intent,
        })
      ),
    candidate: async (assetId, id) =>
      candidate(await request(tokenProvider, candidatePath(assetId, id))),
    pendingCandidates: async (assetId) => {
      const { candidates } = object(await request(tokenProvider, `${assetPath(assetId)}/sources`));
      if (!Array.isArray(candidates)) throw malformed();
      return candidates
        .map(candidate)
        .filter(({ status }) => unfinished.includes(status))
        .map(({ candidateId }) => candidateId);
    },
    upload: (assetId, id, picture, signal) =>
      send(`${candidatePath(assetId, id)}/bytes`, picture, signal),
    uploadOriginal: (assetId, id, original, signal) =>
      send(`${candidatePath(assetId, id)}/temporary-picture`, original, signal),
    crop: async (assetId, id, region, signal) =>
      candidate(
        await request(tokenProvider, `${candidatePath(assetId, id)}/crop`, {
          method: 'POST',
          json: region,
          signal,
        })
      ),
    accept: async (assetId, id, intent, intentId) =>
      candidate(
        await request(tokenProvider, `${candidatePath(assetId, id)}/accept`, {
          method: 'POST',
          headers: { 'X-Correlation-Id': intentId },
          json: intent,
        })
      ),
    withdraw: (assetId, id) =>
      stop<'withdrawn' | 'accepted'>(candidatePath(assetId, id), 'withdrawn', 'accepted'),
    wait: () => new Promise((resolve) => setTimeout(resolve, 500)),
  };
}

/** Reads and saves Profile pictures as Assets. */
export const pictureStorage = {
  async policy(options: { signal?: AbortSignal; tokenProvider: TokenProvider }) {
    return picturePolicy(
      await request(options.tokenProvider, `${assetUrl}/asset-types/picture/policy`, {
        signal: options.signal,
      })
    );
  },

  async asset(
    assetId: string,
    options: { signal?: AbortSignal; tokenProvider: TokenProvider }
  ): Promise<PictureAsset> {
    const { sourceSetRevision } = object(
      await request(options.tokenProvider, `${assetPath(assetId)}/sources`, {
        signal: options.signal,
      })
    );
    return { assetId, sourceSetRevision: text(sourceSetRevision) };
  },

  /** Returns the Profile that shows the saved picture. */
  async save(
    command: EditedPicture<Blob> & {
      expectedVersion: number;
      asset: PictureAsset | null;
      profile: Profile;
      tokenProvider: TokenProvider;
      signal: AbortSignal;
      onCommit: () => void;
    }
  ): Promise<Profile> {
    const { profile, tokenProvider, asset } = command;
    const assetId = await savePicture(savingApi(tokenProvider), command, command);
    let saved: Profile;
    try {
      saved = await userApi.ensureProfile({ expectedProfileId: profile.id, tokenProvider });
    } catch {
      // The picture is saved. Only an attachment changes the Profile, and by exactly one version.
      return asset
        ? profile
        : { ...profile, pictureAssetId: assetId, version: command.expectedVersion + 1 };
    }
    if (saved.pictureAssetId !== assetId)
      throw new PictureSaveError(
        'conflict',
        'Your saved picture changed before this one was saved.'
      );
    return saved;
  },
};
