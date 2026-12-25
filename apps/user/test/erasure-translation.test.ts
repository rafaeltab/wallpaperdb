import { describe, expect, it } from 'vitest';
import { decodeContributorErased, erasureCommandEvent } from '../src/adapters/erasure/index.js';
import { drivenAdapterUnitTests, drivingAdapterUnitTests } from './helpers/tags.js';

const at = new Date('2030-01-01T00:00:00.000Z');
const command = {
  id: 'erase_1',
  profileId: 'user_private',
  correlationId: 'erasure_1',
  attempts: 2,
  trace: { traceParent: null, traceState: null },
} as const;
const context = {
  specversion: '1.0',
  id: 'erase_1:2',
  source: 'https://wallpaperdb/user',
  time: '2030-01-01T00:00:00.000Z',
  datacontenttype: 'application/json',
  correlationid: 'erasure_1',
};

describe('erasure commands', drivenAdapterUnitTests, () => {
  it('asks Wallpaper to erase the contributor', () => {
    expect(erasureCommandEvent({ ...command, target: 'wallpapers' }, at)).toEqual({
      ...context,
      type: 'contributor.commands.erase',
      data: { commandId: 'erase_1', contributorId: 'user_private' },
    });
  });
  it('asks Asset to erase the Owner', () => {
    expect(
      erasureCommandEvent(
        { ...command, target: 'assets', trace: { traceParent: 'parent', traceState: 'state' } },
        at
      )
    ).toEqual({
      ...context,
      traceparent: 'parent',
      tracestate: 'state',
      type: 'asset.command.erase-owner',
      data: {
        commandId: 'erase_1',
        applicationReference: 'erase_1',
        ownerSubject: 'user_private',
      },
    });
  });
  it.each(['wallpapers', 'assets'] as const)(
    'is a new occurrence of the same command to %s with every attempt',
    (target) => {
      const [first, second] = [0, 1].map((attempts) =>
        erasureCommandEvent({ ...command, target, attempts }, at)
      );
      expect(second?.id).not.toBe(first?.id);
      expect(second?.data).toEqual(first?.data);
    }
  );
});

describe('contributor erasure results', drivingAdapterUnitTests, () => {
  const event = {
    specversion: '1.0',
    id: 'contributor-erased:erase_1',
    source: 'https://wallpaperdb/wallpaper',
    type: 'contributor.results.erased',
    time: '2030-01-01T00:00:00.000Z',
    datacontenttype: 'application/json',
    correlationid: 'erase_1',
    causationid: 'erase_1:0',
    causationsource: 'https://wallpaperdb/user',
    data: { commandId: 'erase_1', deletedWallpapers: 4 },
  };
  const decode = (input: unknown) => decodeContributorErased(Buffer.from(JSON.stringify(input)));

  it('confirms the command with the number of deleted Wallpapers', () => {
    const { data: _data, ...result } = event;
    expect(decode(event)).toEqual({
      confirmation: { commandId: 'erase_1', target: 'wallpapers', deletedWallpapers: 4 },
      context: result,
    });
  });
  it.each([
    { ...event, source: 'https://wallpaperdb/asset' },
    { ...event, causationsource: 'https://wallpaperdb/asset' },
    { ...event, type: 'contributor.commands.erase' },
    { ...event, data: { ...event.data, deletedWallpapers: -1 } },
    { ...event, data: { ...event.data, contributorId: 'user_private' } },
    { ...event, unknown: true },
  ])('refuses a result outside the contract', (input) => {
    expect(decode(input)).toBeNull();
  });
  it('refuses bytes that are not JSON', () => {
    expect(decodeContributorErased(Buffer.from([0xff]))).toBeNull();
    expect(decodeContributorErased(Buffer.from('{'))).toBeNull();
  });
});
