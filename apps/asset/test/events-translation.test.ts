import { headers } from 'nats';
import { expect, it } from 'vitest';
import { translateEvent } from '../src/adapters/events/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const profile = {
  id: 'profile-1',
  displayName: 'Name',
  handle: 'handle',
  claimGeneration: 1,
  biographyMarkdown: 'private text',
  pictureAssetId: 'picture-1',
  version: 2,
  createdAt: '2026-09-24T10:00:00.000Z',
  updatedAt: '2026-09-24T10:00:00.000Z',
};
const profileUpdated = {
  eventId: 'profile-change',
  eventType: 'profile.updated',
  timestamp: '2026-09-24T10:00:00.000Z',
  profile,
  change: {
    type: 'picture-changed',
    before: null,
    after: 'picture-1',
    source: 'upload',
    asset: {
      id: 'picture-1',
      storageBucket: 'pictures',
      storageKey: 'picture.webp',
      mimeType: 'image/webp',
      width: 128,
      height: 128,
      fileSizeBytes: 30,
    },
  },
};

it(
  'translates profile picture changes and retained snapshots without leaking other profile details',
  drivingAdapterUnitTests,
  () => {
    expect(translateEvent('profile.updated', encode(profileUpdated))).toEqual({
      kind: 'profile',
      occurrence: { source: 'wallpaperdb/user', id: 'profile-change' },
      occurredAt: '2026-09-24T10:00:00.000Z',
      profile: {
        id: 'profile-1',
        version: 2,
        pictureId: 'picture-1',
        updatedAt: '2026-09-24T10:00:00.000Z',
      },
      asset: {
        id: 'picture-1',
        storageBucket: 'pictures',
        storageKey: 'picture.webp',
        mimeType: 'image/webp',
        width: 128,
        height: 128,
        fileSizeBytes: 30,
        createdAt: '2026-09-24T10:00:00.000Z',
      },
    });
    expect(
      translateEvent(
        'profile.created',
        encode({ ...profileUpdated, eventType: 'profile.created', change: { type: 'created' } })
      )
    ).toMatchObject({
      kind: 'profile',
      profile: { id: 'profile-1', version: 2, pictureId: 'picture-1' },
    });
    expect(translateEvent('profile.created', encode(profileUpdated))).toBeUndefined();
    const { storageBucket: _bucket, storageKey: _key, ...picture } = profileUpdated.change.asset;
    const reference = { owner: 'user', id: picture.id };
    expect(
      translateEvent(
        'profile.updated',
        encode({
          ...profileUpdated,
          change: { ...profileUpdated.change, asset: { ...picture, reference } },
        })
      )
    ).toMatchObject({
      kind: 'profile',
      asset: { ...picture, reference, createdAt: profileUpdated.timestamp },
    });
  }
);

it(
  'rejects malformed payloads, retired subjects, and incomplete binary envelopes',
  drivingAdapterUnitTests,
  () => {
    expect(translateEvent('profile.updated', new Uint8Array([255]))).toBeUndefined();
    expect(translateEvent('wallpaper.uploaded', encode(profileUpdated))).toBeUndefined();
    expect(translateEvent('wallpaper.variant.uploaded', encode(profileUpdated))).toBeUndefined();
    const header = headers();
    header.set('ce-source', 'https://wallpaperdb/user');
    expect(translateEvent('profile.updated', encode(profileUpdated), header)).toBeUndefined();
  }
);

it(
  'rejects a binary envelope whose identity or type disagrees with its payload',
  drivingAdapterUnitTests,
  () => {
    const metadata = headers();
    for (const [key, value] of Object.entries({
      'ce-specversion': '1.0',
      'ce-source': 'https://wallpaperdb/user',
      'ce-id': 'different',
      'ce-type': 'profile.updated',
      'ce-time': '2026-09-24T10:00:00.000Z',
    }))
      metadata.set(key, value);
    expect(translateEvent('profile.updated', encode(profileUpdated), metadata)).toBeUndefined();
    metadata.set('ce-id', 'profile-change');
    metadata.set('ce-type', 'profile.created');
    expect(translateEvent('profile.updated', encode(profileUpdated), metadata)).toBeUndefined();
  }
);

it(
  'preserves binary CloudEvent occurrence identity, causation, and trace headers',
  drivingAdapterUnitTests,
  () => {
    const metadata = headers();
    for (const [key, value] of Object.entries({
      'ce-specversion': '1.0',
      'ce-source': 'https://wallpaperdb/user',
      'ce-id': 'profile-change',
      'ce-type': 'profile.updated',
      'ce-time': '2026-09-24T10:00:00.000Z',
      'ce-correlationid': 'workflow-1',
      'ce-causationid': 'command-1',
      'ce-causationsource': 'https://wallpaperdb/web',
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      tracestate: 'vendor=value',
    }))
      metadata.set(key, value);
    expect(translateEvent('profile.updated', encode(profileUpdated), metadata)).toMatchObject({
      occurrence: { source: 'https://wallpaperdb/user', id: 'profile-change' },
      correlationId: 'workflow-1',
      causationId: 'command-1',
      causationSource: 'https://wallpaperdb/web',
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      tracestate: 'vendor=value',
    });
  }
);
