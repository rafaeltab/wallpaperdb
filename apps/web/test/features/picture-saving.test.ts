import { describe, expect, it } from 'vitest';
import { savePicture } from '@/features/picture-editor';
import { capabilityTests } from '../helpers/tags';
import { controlledPictureServices } from './controlled-picture-services';

const asset = { assetId: 'asset_saved', sourceSetRevision: '3' };
const oldPicture = { assetId: 'asset_saved', picture: 'old' };
const withPicture = () => controlledPictureServices({ asset, picture: 'old' });

function save(
  services: ReturnType<typeof controlledPictureServices>,
  options: { replaces?: typeof asset; signal?: AbortSignal; onCommit?: () => void } = {}
) {
  return savePicture(
    services.api,
    { picture: 'new', expectedVersion: 1, asset: options.replaces ?? null },
    {
      signal: options.signal ?? new AbortController().signal,
      onCommit: options.onCommit ?? (() => undefined),
    }
  );
}

describe('saving a first picture', capabilityTests, () => {
  it('reports success only after the Profile shows the picture', async () => {
    const services = controlledPictureServices();
    await expect(save(services)).resolves.toBe('asset_new');
    expect(services.shown()).toEqual({ assetId: 'asset_new', picture: 'new' });
  });

  it('commits right before Asset may accept the picture', async () => {
    const services = controlledPictureServices();
    let callsAtCommit: string[] = [];
    await save(services, {
      onCommit: () => {
        callsAtCommit = [...services.calls];
      },
    });
    expect(callsAtCommit.at(-1)).toBe('expectSource');
    expect(callsAtCommit).not.toContain('accept');
  });

  it.each(['begin', 'propose', 'upload', 'candidate', 'expectSource'] as const)(
    'leaves no picture or Asset when cancelled during %s',
    async (step) => {
      const services = controlledPictureServices();
      const cancel = new AbortController();
      services.before(step, () => cancel.abort());
      await expect(save(services, { signal: cancel.signal })).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(services.shown()).toBeNull();
      expect(services.assets()).toEqual([]);
      expect(services.calls).not.toContain('accept');
    }
  );

  it.each(['propose', 'expectSource', 'accept'] as const)(
    'reports a conflict when the Profile changes before %s',
    async (step) => {
      const services = controlledPictureServices();
      services.before(step, () => services.changeProfile());
      await expect(save(services)).rejects.toMatchObject({ kind: 'conflict' });
      expect(services.shown()).toBeNull();
      expect(services.assets()).toEqual([]);
    }
  );

  it('succeeds when only the response to the acceptance is lost', async () => {
    const services = controlledPictureServices();
    services.loseResponse('accept');
    await expect(save(services)).resolves.toBe('asset_new');
    expect(services.shown()).toEqual({ assetId: 'asset_new', picture: 'new' });
  });

  it('succeeds when the attachment can no longer be read but User already attached it', async () => {
    const services = controlledPictureServices();
    services.before('accept', () => {
      services.before('attachment', () => {
        if (services.shown()) services.loseResponse('attachment');
      });
    });
    await expect(save(services)).resolves.toBe('asset_new');
  });

  it('leaves no picture or Asset when the attachment can no longer be read', async () => {
    const services = controlledPictureServices();
    services.before('accept', () => services.loseResponse('attachment'));
    await expect(save(services)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(services.shown()).toBeNull();
    expect(services.assets()).toEqual([]);
  });

  it('gives up without an Asset when the picture is never confirmed', async () => {
    const services = controlledPictureServices();
    services.before('accept', () => services.stall());
    await expect(save(services)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(services.shown()).toBeNull();
    expect(services.assets()).toEqual([]);
  });
});

describe('replacing a picture', capabilityTests, () => {
  it('shows the new picture on the same Asset', async () => {
    const services = withPicture();
    await expect(save(services, { replaces: asset })).resolves.toBe('asset_saved');
    expect(services.shown()).toEqual({ assetId: 'asset_saved', picture: 'new' });
  });

  it('is not affected by another Profile change', async () => {
    const services = withPicture();
    services.before('upload', () => services.changeProfile());
    await expect(save(services, { replaces: asset })).resolves.toBe('asset_saved');
  });

  it.each(['propose', 'accept'] as const)(
    'keeps the picture another session saved before %s',
    async (step) => {
      const services = withPicture();
      services.before(step, () => services.replaceElsewhere('winner'));
      await expect(save(services, { replaces: asset })).rejects.toMatchObject({ kind: 'conflict' });
      expect(services.shown()).toEqual({ assetId: 'asset_saved', picture: 'winner' });
      expect(services.pending()).toEqual([]);
    }
  );

  it('keeps the old picture when another save withdraws this one before acceptance', async () => {
    const services = withPicture();
    services.before('accept', () => services.withdrawElsewhere());
    await expect(save(services, { replaces: asset })).rejects.toMatchObject({
      kind: 'unavailable',
    });
    expect(services.shown()).toEqual(oldPicture);
  });

  it.each(['propose', 'upload', 'candidate'] as const)(
    'keeps the old picture when cancelled during %s',
    async (step) => {
      const services = withPicture();
      const cancel = new AbortController();
      services.before(step, () => cancel.abort());
      await expect(
        save(services, { replaces: asset, signal: cancel.signal })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(services.shown()).toEqual(oldPicture);
      expect(services.pending()).toEqual([]);
    }
  );

  it.each([
    { status: 'rejected' as const, kind: 'rejected' },
    { status: 'cancelled' as const, kind: 'unavailable' },
    { status: 'inspecting' as const, kind: 'unavailable' },
  ])('keeps the old picture when Asset leaves the new one $status', async ({ status, kind }) => {
    const services = withPicture();
    services.inspectAs(status);
    await expect(save(services, { replaces: asset })).rejects.toMatchObject({ kind });
    expect(services.shown()).toEqual(oldPicture);
    expect(services.pending()).toEqual([]);
  });

  it('succeeds when only the response to the acceptance is lost', async () => {
    const services = withPicture();
    services.loseResponse('accept');
    await expect(save(services, { replaces: asset })).resolves.toBe('asset_saved');
    expect(services.shown()).toEqual({ assetId: 'asset_saved', picture: 'new' });
  });

  it('makes room when earlier saves were left unfinished', async () => {
    const services = withPicture();
    services.leaveCandidate();
    services.leaveCandidate();
    await expect(save(services, { replaces: asset })).resolves.toBe('asset_saved');
    expect(services.pending()).toEqual([]);
  });
});
