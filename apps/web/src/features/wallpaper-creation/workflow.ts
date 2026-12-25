import type { CandidateStatus, CreationApi, CreationOutcome, WallpaperStatus } from './contract';

const STATUS_CHECKS = 30;
/** Sending the image again costs more than a few checks, but an interrupted inspection never ends. */
const RETAINED_INSPECTION_CHECKS = 5;

export async function uploadFirstSource<TFile>(
  api: CreationApi<TFile>,
  file: { readonly value: TFile; readonly size: number },
  request: string | { readonly wallpaperId: string },
  signal: AbortSignal
): Promise<CreationOutcome> {
  signal.throwIfAborted();
  const policy = await api.policy(signal);
  requireUploadSize(file.size, policy.maxBytes);
  let wallpaper = await beginOrResumeWallpaper(api, request, signal);
  const waitFor = async (predicate: (w: WallpaperStatus) => boolean) => {
    for (let i = 0; i < STATUS_CHECKS && !predicate(wallpaper); i++) {
      if (wallpaper.state === 'failed') throw new Error('Wallpaper creation was rejected.');
      await api.wait(signal);
      wallpaper = await api.status(wallpaper.wallpaperId, signal);
    }
    return predicate(wallpaper);
  };
  if (wallpaper.state === 'published') return { kind: 'published', wallpaper };
  if (!(await waitFor((w) => w.assetId !== null))) return { kind: 'pending', wallpaper };
  const asset = wallpaper.assetId;
  if (!asset) return { kind: 'pending', wallpaper };
  let candidate = await retainedCandidate(
    api,
    asset,
    `${wallpaper.wallpaperId}-first-source`,
    signal
  );
  if (!canContinueRetainedCandidate(candidate)) return { kind: 'pending', wallpaper };
  const intent = wallpaper.wallpaperId;
  // Register intent durably before any acceptance can generate its confirmation.
  wallpaper = await registerIntent(api, wallpaper, candidate, signal);
  if (needsBytes(candidate)) {
    candidate = await uploadCandidate(api, asset, candidate.candidateId, file.value, signal);
    if (!isReadyForAcceptance(candidate)) return { kind: 'pending', wallpaper };
  }
  let accepted = candidate;
  if (candidate.status !== 'accepted')
    accepted = await api.accept(asset, candidate.candidateId, intent, signal);
  if (!canWaitForPublication(accepted)) return { kind: 'pending', wallpaper };
  return publicationOutcome(await waitFor((w) => w.state === 'published'), wallpaper);
}

async function registerIntent<TFile>(
  api: CreationApi<TFile>,
  wallpaper: WallpaperStatus,
  candidate: CandidateStatus,
  signal: AbortSignal
): Promise<WallpaperStatus> {
  const id = wallpaper.wallpaperId;
  try {
    await api.expectSource(id, candidate.candidateId, id, signal);
    return wallpaper;
  } catch (error) {
    // An accepted Source can publish the Wallpaper first, which then refuses the repeated intent.
    if (candidate.status !== 'accepted') throw error;
    const current = await api.status(id, signal);
    if (current.state !== 'published') throw error;
    return current;
  }
}

function beginOrResumeWallpaper<TFile>(
  api: CreationApi<TFile>,
  request: string | { readonly wallpaperId: string },
  signal: AbortSignal
): Promise<WallpaperStatus> {
  return typeof request === 'string'
    ? api.begin(request, signal)
    : api.status(request.wallpaperId, signal);
}

function requireUploadSize(size: number, maxBytes: number): void {
  if (size > maxBytes) throw new Error('Image exceeds the current Asset upload policy.');
}

function canContinueRetainedCandidate(candidate: CandidateStatus): boolean {
  if (isAccepting(candidate)) return false;
  if (isRejectedCandidate(candidate))
    throw new Error(
      'The retained upload candidate cannot be accepted. Select the file again to start a new creation.'
    );
  return true;
}

function canWaitForPublication(candidate: CandidateStatus): boolean {
  if (isRejectedCandidate(candidate))
    throw new Error('This image could not be accepted. Check its format and size before retrying.');
  return candidate.status === 'accepted';
}

function publicationOutcome(published: boolean, wallpaper: WallpaperStatus): CreationOutcome {
  return { kind: published ? 'published' : 'pending', wallpaper };
}

function isRejectedCandidate(candidate: CandidateStatus): boolean {
  return candidate.status === 'rejected' || candidate.status === 'cancelled';
}

function isReadyForAcceptance(candidate: CandidateStatus): boolean {
  return candidate.status === 'ready' || candidate.status === 'accepted';
}

function isInspecting(candidate: CandidateStatus): boolean {
  return candidate.status === 'inspecting';
}

function isAccepting(candidate: CandidateStatus): boolean {
  return candidate.status === 'accepting';
}

function needsBytes(candidate: CandidateStatus): boolean {
  return candidate.status === 'awaiting-bytes' || isInspecting(candidate);
}

async function retainedCandidate<TFile>(
  api: CreationApi<TFile>,
  asset: string,
  key: string,
  signal: AbortSignal
): Promise<CandidateStatus> {
  const inspected = await pollCandidate(
    api,
    asset,
    await api.candidate(asset, key, signal),
    isInspecting,
    signal,
    RETAINED_INSPECTION_CHECKS
  );
  return pollCandidate(api, asset, inspected, isAccepting, signal);
}

async function uploadCandidate<TFile>(
  api: CreationApi<TFile>,
  asset: string,
  candidateId: string,
  file: TFile,
  signal: AbortSignal
): Promise<CandidateStatus> {
  const uploaded = await api.upload(asset, candidateId, file, signal);
  if (isRejectedCandidate(uploaded))
    throw new Error('Asset rejected this image. Check its supported format and dimensions.');
  return pollCandidate(api, asset, uploaded, isInspecting, signal);
}

async function pollCandidate<TFile>(
  api: CreationApi<TFile>,
  asset: string,
  candidate: CandidateStatus,
  shouldWait: (candidate: CandidateStatus) => boolean,
  signal: AbortSignal,
  checks = STATUS_CHECKS
): Promise<CandidateStatus> {
  for (let i = 0; i < checks && shouldWait(candidate); i++) {
    await api.wait(signal);
    candidate = await api.candidateStatus(asset, candidate.candidateId, signal);
  }
  return candidate;
}
