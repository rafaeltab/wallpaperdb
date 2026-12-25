import { browserUuid } from '@/lib/browser-uuid';
import { getAuthToken } from '@/lib/auth/token-provider';
import {
  type CandidateStatus,
  type CreationApi,
  type ManagedCandidate,
  type OwnedSources,
  type SourceBatchApi,
  ServiceUnavailableError,
  SourceIntakeError,
  type WallpaperStatus,
} from '../index';

const wallpaperUrl = import.meta.env.VITE_WALLPAPER_URL || '/wallpaper';
const assetUrl = import.meta.env.VITE_ASSET_URL || '/asset';
function object(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('Invalid service response');
  return Object.fromEntries(Object.entries(input));
}
function isNullableString(value: unknown): value is string | null {
  return typeof value === 'string' || value === null;
}

function isWallpaperState(value: unknown): value is WallpaperStatus['state'] {
  return (
    value === 'creating-asset' ||
    value === 'awaiting-source' ||
    value === 'accepting-source' ||
    value === 'published' ||
    value === 'failed'
  );
}

function status(input: unknown): WallpaperStatus {
  const v = object(input);
  const state = v.state;
  if (
    typeof v.wallpaperId !== 'string' ||
    typeof v.createdAt !== 'string' ||
    !isNullableString(v.assetId) ||
    !isNullableString(v.sourceId) ||
    !isWallpaperState(state)
  )
    throw new Error('Invalid Wallpaper response');
  return {
    wallpaperId: v.wallpaperId,
    createdAt: v.createdAt,
    assetId: v.assetId,
    sourceId: v.sourceId,
    state,
    ...(typeof v.candidateId === 'string' ? { candidateId: v.candidateId } : {}),
    ...(v.attentionRequired === true ? { attentionRequired: true } : {}),
  };
}
function candidate(input: unknown): CandidateStatus {
  const v = object(input);
  if (typeof v.candidateId !== 'string' || typeof v.status !== 'string')
    throw new Error('Invalid candidate response');
  return { candidateId: v.candidateId, status: v.status };
}
async function request(url: string, init: RequestInit = {}, sourceManagement = false) {
  const unreachable = (error: unknown) => {
    if (init.signal?.aborted) throw error;
    throw new ServiceUnavailableError(
      'The upload service could not be reached. Check your connection and try again with the same file.'
    );
  };
  // Without a connection the session cannot refresh its token. A missing token means signed out.
  const token = await getAuthToken().catch(unreachable);
  if (!token)
    throw new Error(
      sourceManagement ? 'Sign in to manage Wallpaper Sources.' : 'Sign in to create a Wallpaper.'
    );
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(url, { ...init, headers }).catch(unreachable);
  if (!response.ok) throw responseError(response, sourceManagement);
  return response;
}
function retryAfterSeconds(header: string | null): number | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds : undefined;
  const date = Date.parse(trimmed);
  if (!Number.isFinite(date)) return undefined;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}
function responseError({ status, headers }: Response, sourceManagement: boolean): Error {
  if (sourceManagement && (status === 409 || status === 422))
    return new Error(
      'Sources changed or this Source cannot be changed. Review the current Sources and try again.'
    );
  if (status === 409)
    return new SourceIntakeError(
      'Sources changed or their current limit was reached. Retry this file against the current set.',
      true
    );
  if (status === 413) return new SourceIntakeError('Image exceeds the current upload limit.', true);
  if (status === 422)
    return new SourceIntakeError('Asset rejected this image under its current policy.', true);
  if (status === 401) return new Error('Your session expired. Sign in again.');
  const message = 'The upload service is temporarily unavailable. Try again with the same file.';
  return [429, 502, 503, 504].includes(status)
    ? new ServiceUnavailableError(
        message,
        retryAfterSeconds(headers.get('Retry-After')),
        status === 429
      )
    : new Error(message);
}
const json = (body: unknown) => ({
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
export async function uploadPolicy(
  signal: AbortSignal
): Promise<{ maxBytes: number; maxPixels: number; maxAxis: number }> {
  const value = object(
    await (await request(`${assetUrl}/asset-types/wallpaper/policy`, { signal })).json()
  );
  const admission = object(object(value.policy).admission);
  const positive = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  if (
    !positive(admission.maxBytes) ||
    !positive(admission.maxPixels) ||
    !positive(admission.maxAxis)
  )
    throw new Error('Invalid Asset upload policy');
  return {
    maxBytes: admission.maxBytes,
    maxPixels: admission.maxPixels,
    maxAxis: admission.maxAxis,
  };
}
export function browserCreationApi(): CreationApi<File> {
  return {
    candidateStatus: async (asset, id, signal) =>
      candidate(
        await (
          await request(
            `${assetUrl}/assets/${encodeURIComponent(asset)}/source-candidates/${encodeURIComponent(id)}`,
            { signal }
          )
        ).json()
      ),
    begin: async (key, signal) =>
      status(
        await (
          await request(`${wallpaperUrl}/wallpapers`, {
            method: 'POST',
            ...json({}),
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
            signal,
          })
        ).json()
      ),
    status: async (id, signal) =>
      status(
        await (
          await request(`${wallpaperUrl}/wallpapers/${encodeURIComponent(id)}`, { signal })
        ).json()
      ),
    policy: uploadPolicy,
    candidate: async (asset, key, signal) =>
      candidate(
        await (
          await request(`${assetUrl}/assets/${encodeURIComponent(asset)}/source-candidates`, {
            method: 'POST',
            ...json({ operation: 'add', expectedSourceSetRevision: '0' }),
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
            signal,
          })
        ).json()
      ),
    expectSource: async (id, candidateId, intentId, signal) => {
      await request(`${wallpaperUrl}/wallpapers/${encodeURIComponent(id)}/first-source`, {
        method: 'PUT',
        ...json({ candidateId, intentId }),
        signal,
      });
    },
    upload: async (asset, id, file, signal) =>
      candidate(
        await (
          await request(
            `${assetUrl}/assets/${encodeURIComponent(asset)}/source-candidates/${encodeURIComponent(id)}/bytes`,
            {
              method: 'PUT',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: file,
              signal,
            }
          )
        ).json()
      ),
    accept: async (asset, id, intentId, signal) =>
      candidate(
        await (
          await request(
            `${assetUrl}/assets/${encodeURIComponent(asset)}/source-candidates/${encodeURIComponent(id)}/accept`,
            {
              method: 'POST',
              ...json({ operation: 'add', expectedSourceSetRevision: '0' }),
              headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': intentId },
              signal,
            }
          )
        ).json()
      ),
    wait: (signal) =>
      new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => {
          clearTimeout(timer);
          reject(new DOMException('Cancelled', 'AbortError'));
        };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', abort);
          resolve();
        }, 1000);
        signal.addEventListener('abort', abort, { once: true });
      }),
  };
}
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
/** Enough to always have an image ready to send. */
const MAX_UNSENT_CREATIONS = 5;

function slots(count: number) {
  const waiting: (() => void)[] = [];
  return {
    async take(signal: AbortSignal) {
      signal.throwIfAborted();
      if (count > 0) {
        count--;
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal.removeEventListener('abort', abort);
          resolve();
        };
        const abort = () => {
          waiting.splice(waiting.indexOf(start), 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        waiting.push(start);
      });
    },
    free() {
      const next = waiting.shift();
      if (next) next();
      else count++;
    },
  };
}

/** Files that are created at the same time share one policy request and send their images in turn.
 * Asset closes a connection that stays silent for 10 seconds, which images that queue for its
 * inspection reach. A file gets its `creationKey` when it may create its Wallpaper, and
 * `onTransfer` runs when its own turn to send starts. Call `finish` when the upload settles. */
export function browserCreationBatch(): (events: {
  creationKey: () => string;
  onTransfer: () => void;
}) => CreationApi<File> & { finish: () => void } {
  const api = browserCreationApi();
  let policy: ReturnType<typeof api.policy> | undefined;
  let lastTransfer: Promise<unknown> = Promise.resolve();
  const creations = slots(MAX_UNSENT_CREATIONS);
  return ({ creationKey, onTransfer }) => {
    let creating = false;
    const finish = () => {
      if (creating) creations.free();
      creating = false;
    };
    return {
      ...api,
      finish,
      async begin(_key, signal) {
        if (!creating) await creations.take(signal);
        creating = true;
        return api.begin(creationKey(), signal);
      },
      policy(signal) {
        // One file's cancellation must not end the request that the other files wait for.
        policy ??= api.policy(new AbortController().signal).catch((error) => {
          policy = undefined;
          throw error;
        });
        return untilAborted(policy, signal);
      },
      upload(asset, id, file, signal) {
        const transfer = lastTransfer.then(() => {
          signal.throwIfAborted();
          onTransfer();
          return api.upload(asset, id, file, signal);
        });
        lastTransfer = transfer.catch(() => undefined);
        return transfer.finally(finish);
      },
    };
  };
}
export async function selectSourceDefault(
  assetId: string,
  sourceId: string,
  revision: string,
  signal: AbortSignal
) {
  await request(
    `${assetUrl}/assets/${encodeURIComponent(assetId)}/default-source`,
    {
      method: 'PUT',
      ...json({ sourceId, expectedSourceSetRevision: revision }),
      signal,
    },
    true
  );
}
export async function withdrawSource(
  assetId: string,
  sourceId: string,
  revision: string,
  signal: AbortSignal
) {
  await request(
    `${assetUrl}/assets/${encodeURIComponent(assetId)}/sources/${encodeURIComponent(sourceId)}`,
    {
      method: 'DELETE',
      ...json({ expectedSourceSetRevision: revision }),
      signal,
    },
    true
  );
}
export async function downloadSourceOriginal(
  assetId: string,
  sourceId: string,
  signal: AbortSignal
) {
  const response = await request(
    `${assetUrl}/assets/${encodeURIComponent(assetId)}/sources/${encodeURIComponent(sourceId)}/original`,
    { signal }
  );
  const filename =
    /filename="([A-Za-z0-9_.-]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ??
    sourceId;
  const blob = await response.blob();
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function isSourceSetRevision(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,39})$/.test(value);
}

function managedSourceOperation(value: unknown, target: unknown): ManagedCandidate['operation'] {
  if (value === 'replace-one')
    return typeof target === 'string' && target.length > 0 ? value : undefined;
  return value === 'add' || value === 'replace-set' ? value : undefined;
}

function isOptionalCandidateCursor(value: unknown): value is string | undefined {
  return (
    value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= 256)
  );
}

function isCandidatePage(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length <= 32;
}

function managedCandidate(input: unknown): ManagedCandidate {
  const v = object(input);
  const operation = managedSourceOperation(v.operation, v.targetSourceId);
  if (
    typeof v.candidateId !== 'string' ||
    !isSourceSetRevision(v.expectedSourceSetRevision) ||
    typeof v.status !== 'string' ||
    operation === undefined ||
    ![
      'awaiting-bytes',
      'inspecting',
      'ready',
      'accepting',
      'accepted',
      'rejected',
      'cancelled',
    ].includes(v.status) ||
    (v.status === 'accepted' && typeof v.sourceId !== 'string')
  )
    throw new Error('Invalid Source candidate response');
  return {
    candidateId: v.candidateId,
    expectedSourceSetRevision: v.expectedSourceSetRevision,
    operation,
    ...(typeof v.targetSourceId === 'string' ? { targetSourceId: v.targetSourceId } : {}),
    status: v.status,
    ...(typeof v.sourceId === 'string' ? { sourceId: v.sourceId } : {}),
    ...(typeof v.reason === 'string' ? { reason: v.reason } : {}),
  };
}
export async function ownedSources(
  asset: string,
  signal: AbortSignal,
  candidateCursor?: string
): Promise<OwnedSources> {
  const v = object(
    await (
      await request(
        `${assetUrl}/assets/${encodeURIComponent(asset)}/sources${candidateCursor ? `?candidateCursor=${encodeURIComponent(candidateCursor)}` : ''}`,
        { signal }
      )
    ).json()
  );
  if (
    !isSourceSetRevision(v.sourceSetRevision) ||
    !isNullableString(v.defaultSourceId) ||
    !Array.isArray(v.sources) ||
    !isCandidatePage(v.candidates) ||
    typeof v.hasPendingCandidates !== 'boolean' ||
    !isOptionalCandidateCursor(v.nextCandidateCursor)
  )
    throw new Error('Invalid owned Sources response');
  return {
    sourceSetRevision: v.sourceSetRevision,
    defaultSourceId: v.defaultSourceId,
    hasPendingCandidates: v.hasPendingCandidates,
    ...(typeof v.nextCandidateCursor === 'string'
      ? { nextCandidateCursor: v.nextCandidateCursor }
      : {}),
    candidates: v.candidates.map(managedCandidate),
    sources: v.sources.map((input) => {
      const s = object(input),
        facts = object(s.facts);
      if (
        typeof s.sourceId !== 'string' ||
        typeof facts.width !== 'number' ||
        typeof facts.height !== 'number'
      )
        throw new Error('Invalid accepted Source response');
      return { sourceId: s.sourceId, facts: { width: facts.width, height: facts.height } };
    }),
  };
}
export function browserSourceBatchApi(): SourceBatchApi<File> {
  const creation = browserCreationApi();
  const path = (asset: string, id: string) =>
    `${assetUrl}/assets/${encodeURIComponent(asset)}/source-candidates/${encodeURIComponent(id)}`;
  return {
    identifier: () => browserUuid(),
    begin: creation.begin,
    wallpaper: creation.status,
    list: ownedSources,
    expectSource: creation.expectSource,
    wait: creation.wait,
    create: async (asset, key, revision, signal, mutation = { operation: 'add' }) =>
      managedCandidate(
        await (
          await request(`${assetUrl}/assets/${encodeURIComponent(asset)}/source-candidates`, {
            method: 'POST',
            ...json({ ...mutation, expectedSourceSetRevision: revision }),
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
            signal,
          })
        ).json()
      ),
    status: async (asset, id, signal) =>
      managedCandidate(await (await request(path(asset, id), { signal })).json()),
    upload: async (asset, id, file, signal) =>
      managedCandidate(
        await (
          await request(`${path(asset, id)}/bytes`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: file,
            signal,
          })
        ).json()
      ),
    accept: async (asset, id, revision, correlation, signal, mutation = { operation: 'add' }) =>
      managedCandidate(
        await (
          await request(`${path(asset, id)}/accept`, {
            method: 'POST',
            ...json({ ...mutation, expectedSourceSetRevision: revision }),
            headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': correlation },
            signal,
          })
        ).json()
      ),
    cancel: async (asset, id, signal) => {
      await request(path(asset, id), { method: 'DELETE', signal });
    },
  };
}
