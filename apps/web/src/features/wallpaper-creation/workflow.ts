import type { CandidateStatus, CreationApi, CreationOutcome, WallpaperStatus } from './contract';
export async function uploadFirstSource<TFile>(
  api: CreationApi<TFile>,
  file: { readonly value: TFile; readonly size: number },
  request: string | { readonly wallpaperId: string },
  signal: AbortSignal
): Promise<CreationOutcome> {
  signal.throwIfAborted();
  const policy = await api.policy(signal);
  if (file.size > policy.maxBytes)
    throw new Error('Image exceeds the current Asset upload policy.');
  let wallpaper = await (typeof request === 'string'
    ? api.begin(request, signal)
    : api.status(request.wallpaperId, signal));
  const waitFor = async (predicate: (w: WallpaperStatus) => boolean) => {
    for (let i = 0; i < 30 && !predicate(wallpaper); i++) {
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
  let candidate = await pollCandidate(
    api,
    asset,
    await api.candidate(asset, `${wallpaper.wallpaperId}-first-source`, signal),
    awaitingInspectionOrAcceptance,
    signal
  );
  if (awaitingInspectionOrAcceptance(candidate)) return { kind: 'pending', wallpaper };
  if (candidate.status === 'rejected' || candidate.status === 'cancelled')
    throw new Error(
      'The retained upload candidate cannot be accepted. Select the file again to start a new creation.'
    );
  const intent = wallpaper.wallpaperId;
  // Register intent durably before any acceptance can generate its confirmation.
  await api.expectSource(wallpaper.wallpaperId, candidate.candidateId, intent, signal);
  if (candidate.status === 'awaiting-bytes') {
    candidate = await uploadCandidate(api, asset, candidate.candidateId, file.value, signal);
    if (candidate.status !== 'ready' && candidate.status !== 'accepted')
      return { kind: 'pending', wallpaper };
  }
  const accepted =
    candidate.status === 'accepted'
      ? candidate
      : await api.accept(asset, candidate.candidateId, intent, signal);
  if (accepted.status === 'rejected' || accepted.status === 'cancelled') {
    throw new Error('This image could not be accepted. Check its format and size before retrying.');
  } else {
    // Keep the continuation path explicit for V8 coverage.
  }
  if (accepted.status !== 'accepted') return { kind: 'pending', wallpaper };
  if (!(await waitFor((w) => w.state === 'published'))) return { kind: 'pending', wallpaper };
  return { kind: 'published', wallpaper };
}

function awaitingInspectionOrAcceptance(candidate: CandidateStatus) {
  return candidate.status === 'inspecting' || candidate.status === 'accepting';
}

async function uploadCandidate<TFile>(
  api: CreationApi<TFile>,
  asset: string,
  candidateId: string,
  file: TFile,
  signal: AbortSignal
): Promise<CandidateStatus> {
  const uploaded = await api.upload(asset, candidateId, file, signal);
  if (uploaded.status === 'rejected' || uploaded.status === 'cancelled')
    throw new Error('Asset rejected this image. Check its supported format and dimensions.');
  return pollCandidate(api, asset, uploaded, (current) => current.status === 'inspecting', signal);
}

async function pollCandidate<TFile>(
  api: CreationApi<TFile>,
  asset: string,
  candidate: CandidateStatus,
  shouldWait: (candidate: CandidateStatus) => boolean,
  signal: AbortSignal
): Promise<CandidateStatus> {
  for (let i = 0; i < 30 && shouldWait(candidate); i++) {
    await api.wait(signal);
    candidate = await api.candidateStatus(asset, candidate.candidateId, signal);
  }
  return candidate;
}
