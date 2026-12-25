import {
  type PictureAsset,
  type PictureAttachment,
  type PictureCandidate,
  PictureSaveError,
  type PictureSavingApi,
} from '@/features/picture-editor';

type Step = Exclude<keyof PictureSavingApi<string>, 'identifier' | 'wait'>;

const conflict = () => new PictureSaveError('conflict', 'Changed elsewhere');
const lost = () => new PictureSaveError('unavailable', 'Response lost');
const unfinished: readonly string[] = ['awaiting-bytes', 'inspecting', 'awaiting-crop', 'ready'];

/** In-memory User and Asset with the rules a save depends on. */
export function controlledPictureServices(saved?: { asset: PictureAsset; picture: string }) {
  let sequence = 0;
  let profileVersion = 1;
  let shown = saved ? { assetId: saved.asset.assetId, picture: saved.picture } : null;
  let revision = Number(saved?.asset.sourceSetRevision ?? 0);
  let attachment:
    | {
        id: string;
        state: PictureAttachment['state'];
        assetId: string;
        expected?: { candidateId: string; intentId: string };
      }
    | undefined;
  const candidates = new Map<
    string,
    { status: PictureCandidate['status']; bytes?: string; reason?: string; original?: boolean }
  >();
  const assets = new Set(saved ? [saved.asset.assetId] : []);
  const before = new Map<Step, () => void>();
  const losing = new Set<Step>();
  const calls: Step[] = [];
  let inspection: PictureCandidate['status'] = 'ready';
  let cropRejection: string | undefined;
  let settles = true;

  async function step<T>(name: Step, act: () => T): Promise<T> {
    calls.push(name);
    before.get(name)?.();
    const result = act();
    if (losing.delete(name)) throw lost();
    return result;
  }
  const requireAttachment = (id: string) => {
    if (attachment?.id !== id) throw new PictureSaveError('missing', 'No such attachment');
    return attachment;
  };
  const attachmentView = (): PictureAttachment => {
    if (!attachment) throw new PictureSaveError('missing', 'No such attachment');
    const { id, state, assetId } = attachment;
    return { attachmentId: id, state, assetId: state === 'creating-asset' ? null : assetId };
  };
  const candidate = (id: string) => {
    const found = candidates.get(id);
    if (!found) throw new PictureSaveError('missing', 'No such candidate');
    return found;
  };
  const view = (id: string): PictureCandidate => {
    const { status, reason } = candidate(id);
    return { candidateId: id, status, ...(reason ? { reason } : {}) };
  };

  const api: PictureSavingApi<string> = {
    identifier: () => `id-${++sequence}`,
    begin: (_key, expectedVersion) =>
      step('begin', () => {
        if (expectedVersion !== profileVersion) throw conflict();
        attachment = {
          id: `attachment-${++sequence}`,
          state: 'creating-asset',
          assetId: 'asset_new',
        };
        assets.add('asset_new');
        return attachmentView();
      }),
    attachment: (id) =>
      step('attachment', () => {
        requireAttachment(id);
        return attachmentView();
      }),
    expectSource: (id, source) =>
      step('expectSource', () => {
        const open = requireAttachment(id);
        if (open.state !== 'awaiting-source') throw conflict();
        open.expected = source;
        open.state = 'accepting-source';
      }),
    abandon: (id) =>
      step('abandon', () => {
        const open = requireAttachment(id);
        if (open.state === 'attached') return 'attached' as const;
        open.state = 'abandoned';
        assets.delete(open.assetId);
        return 'abandoned' as const;
      }),
    propose: (_assetId, _key, intent) =>
      step('propose', () => {
        if (intent.expectedSourceSetRevision !== String(revision)) throw conflict();
        if ([...candidates.values()].filter(({ status }) => unfinished.includes(status)).length > 1)
          throw new PictureSaveError('candidates-full', 'Too many candidates');
        const id = `candidate-${++sequence}`;
        candidates.set(id, { status: 'awaiting-bytes' });
        return view(id);
      }),
    candidate: (_assetId, id) => step('candidate', () => view(id)),
    pendingCandidates: () =>
      step('pendingCandidates', () =>
        [...candidates].flatMap(([id, { status }]) => (unfinished.includes(status) ? [id] : []))
      ),
    upload: (_assetId, id, picture) =>
      step('upload', () => {
        Object.assign(candidate(id), { status: 'inspecting', bytes: picture });
        return view(id);
      }),
    uploadOriginal: (_assetId, id, original) =>
      step('uploadOriginal', () => {
        Object.assign(candidate(id), { status: 'inspecting', bytes: original, original: true });
        return view(id);
      }),
    crop: (_assetId, id, { x, y, width, height }) =>
      step('crop', () => {
        const uploaded = candidate(id);
        if (uploaded.status !== 'awaiting-crop')
          throw new PictureSaveError('unavailable', 'Nothing to crop');
        uploaded.status = cropRejection ? 'rejected' : 'ready';
        uploaded.reason = cropRejection;
        uploaded.bytes = `${uploaded.bytes} at ${[x, y, width, height].join(' ')}`;
        return view(id);
      }),
    accept: (assetId, id, intent, intentId) =>
      step('accept', () => {
        const accepted = candidate(id);
        if (intent.expectedSourceSetRevision !== String(revision)) throw conflict();
        if (accepted.status !== 'ready')
          throw new PictureSaveError('unavailable', 'The save ended before acceptance');
        revision++;
        accepted.status = 'accepted';
        const picture = accepted.bytes ?? '';
        if (intent.operation === 'replace-set') shown = { assetId, picture };
        else if (
          attachment?.state === 'accepting-source' &&
          attachment.expected?.candidateId === id &&
          attachment.expected.intentId === intentId
        ) {
          attachment.expected = undefined;
          pendingAttachment = { assetId, picture };
        }
        return view(id);
      }),
    withdraw: (_assetId, id) =>
      step('withdraw', () => {
        const open = candidate(id);
        if (open.status === 'accepted') return 'accepted' as const;
        open.status = 'cancelled';
        return 'withdrawn' as const;
      }),
    async wait() {
      if (!settles) return;
      for (const pending of candidates.values())
        if (pending.status === 'inspecting')
          pending.status =
            pending.original && inspection === 'ready' ? 'awaiting-crop' : inspection;
      if (attachment?.state === 'creating-asset') attachment.state = 'awaiting-source';
      if (attachment?.state === 'accepting-source' && pendingAttachment) {
        shown = pendingAttachment;
        attachment.state = 'attached';
        profileVersion++;
      }
    },
  };
  let pendingAttachment: { assetId: string; picture: string } | undefined;

  return {
    api,
    calls,
    shown: () => shown,
    assets: () => [...assets],
    pending: () => [...candidates.values()].filter(({ status }) => unfinished.includes(status)),
    /** Runs right before the service handles this request. */
    before: (name: Step, act: () => void) => before.set(name, act),
    /** The service handles this request once, but its response never arrives. */
    loseResponse: (name: Step) => losing.add(name),
    inspectAs(status: PictureCandidate['status']) {
      inspection = status;
    },
    /** Asset refuses the result of the next crops. */
    rejectCrop(reason: string) {
      cropRejection = reason;
    },
    stall() {
      settles = false;
    },
    leaveCandidate() {
      candidates.set(`left-${++sequence}`, { status: 'awaiting-bytes' });
    },
    /** Another session replaces the picture. */
    replaceElsewhere(picture: string) {
      revision++;
      if (shown) shown = { ...shown, picture };
    },
    /** Another session needs the room this save takes. */
    withdrawElsewhere() {
      for (const open of candidates.values())
        if (unfinished.includes(open.status)) open.status = 'cancelled';
    },
    /** Any other Profile change ends an unfinished attachment. */
    changeProfile() {
      profileVersion++;
      if (attachment && attachment.state !== 'attached') attachment.state = 'conflicted';
    },
  };
}
