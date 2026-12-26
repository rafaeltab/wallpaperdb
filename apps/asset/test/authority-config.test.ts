import { describe, expect, it } from 'vitest';
import { parseAuthority } from '../src/authority.js';
import { authorityFixture } from './fixtures/authority.js';
import { functionalDetailTests } from './helpers/tags.js';
describe('trusted Asset authority file', functionalDetailTests, () => {
  it('validates independent finite read, transfer, staging and reclamation operation limits', () => {
    const raw = authorityFixture();
    expect(parseAuthority(raw).sourceOperations).toEqual({
      readLifetimeMs: 300000,
      reclamationTimeoutMs: 5000,
      transferTimeoutMs: 30000,
      maxConcurrentTransfers: 32,
      maxStagedBytes: 268435456,
    });
    for (const sourceOperations of [
      { readLifetimeMs: 0, reclamationTimeoutMs: 5000 },
      { readLifetimeMs: 300000, reclamationTimeoutMs: Infinity },
      { readLifetimeMs: 300000, reclamationTimeoutMs: 30001 },
      { transferTimeoutMs: 999 },
      { transferTimeoutMs: 600001 },
      { maxConcurrentTransfers: 0 },
      { maxConcurrentTransfers: 513 },
      { maxStagedBytes: 0 },
      { maxStagedBytes: 4294967297 },
    ])
      expect(() => parseAuthority({ ...raw, sourceOperations })).toThrow();
    expect(
      parseAuthority({
        ...raw,
        sourceOperations: {
          readLifetimeMs: 1000,
          reclamationTimeoutMs: 100,
          transferTimeoutMs: 5000,
          maxConcurrentTransfers: 8,
          maxStagedBytes: 1048576,
        },
      }).identity
    ).not.toBe(parseAuthority(raw).identity);
  });
  it('defaults the shared native file budget and keeps background work within it', () => {
    const raw = authorityFixture();
    expect(parseAuthority(raw).nativeProcessing).toEqual({
      maxFiles: 2,
      maxBackgroundFiles: 1,
      maxPendingFiles: 16,
    });
    expect(
      parseAuthority({
        ...raw,
        nativeProcessing: { maxFiles: 3, maxBackgroundFiles: 3, maxPendingFiles: 4 },
      }).nativeProcessing
    ).toEqual({ maxFiles: 3, maxBackgroundFiles: 3, maxPendingFiles: 4 });
    for (const nativeProcessing of [
      { maxFiles: 1, maxBackgroundFiles: 2 },
      { maxFiles: 0, maxBackgroundFiles: 0 },
      { maxFiles: 2, maxBackgroundFiles: 1, maxPendingFiles: 0 },
      { maxFiles: 2, maxBackgroundFiles: 1, maxPendingFiles: 1025 },
      { maxFiles: 2, maxBackgroundFiles: 1, unbounded: true },
    ])
      expect(() => parseAuthority({ ...raw, nativeProcessing })).toThrow();
  });
  it('defaults the measured supplementary inspection deadline within finite bounds', () => {
    const raw = authorityFixture();
    expect(parseAuthority(raw).inspection).toEqual({ timeoutMs: 30000 });
    expect(parseAuthority({ ...raw, inspection: { timeoutMs: 5000 } }).inspection).toEqual({
      timeoutMs: 5000,
    });
    for (const inspection of [{ timeoutMs: 999 }, { timeoutMs: 600001 }, {}])
      expect(() => parseAuthority({ ...raw, inspection })).toThrow();
  });
  it('defaults the configurable 64 MiB generated output cap and measured rendition limits', () => {
    const raw = authorityFixture();
    const defaults = parseAuthority(raw).renditionProcessing;
    expect(defaults.maxOutputBytes).toBe(64 * 1024 * 1024);
    expect(defaults.timeoutMs).toBeGreaterThanOrEqual(1000);
    expect(defaults.maxWidth).toBeGreaterThanOrEqual(1);
    expect(defaults.maxHeight).toBeGreaterThanOrEqual(1);
    expect(defaults.maxPixels).toBeGreaterThanOrEqual(1);
    expect(defaults.maxAnimationFrames).toBeGreaterThanOrEqual(1);
    expect(defaults.maxAnimationPixels).toBeGreaterThanOrEqual(1);
    expect(
      parseAuthority({
        ...raw,
        renditionProcessing: {
          maxOutputBytes: 1024 * 1024,
          timeoutMs: 15000,
          maxWidth: 5120,
          maxHeight: 4096,
          maxPixels: 16777216,
          maxAnimationFrames: 500,
          maxAnimationPixels: 20000000,
        },
      }).renditionProcessing
    ).toEqual({
      maxOutputBytes: 1024 * 1024,
      timeoutMs: 15000,
      maxWidth: 5120,
      maxHeight: 4096,
      maxPixels: 16777216,
      maxAnimationFrames: 500,
      maxAnimationPixels: 20000000,
      hdrAnimation: { maxAnimationFrames: 76, maxAnimationPixels: 20000000 },
    });
    for (const renditionProcessing of [
      { maxOutputBytes: 0 },
      { maxOutputBytes: 268435457 },
      { timeoutMs: 999 },
      { timeoutMs: 600001 },
      { maxWidth: 0 },
      { maxWidth: 20001 },
      { maxHeight: 0 },
      { maxHeight: 20001 },
      { maxPixels: 0 },
      { maxPixels: 100000001 },
      { maxAnimationFrames: 0 },
      { maxAnimationFrames: 100001 },
      { maxAnimationPixels: 0 },
      { maxAnimationPixels: 1000000001 },
      { extra: true },
    ])
      expect(() => parseAuthority({ ...raw, renditionProcessing })).toThrow();
  });
  it('keeps the measured animated HDR limits under the default staged-byte budget', () => {
    expect(parseAuthority(authorityFixture()).renditionProcessing.hdrAnimation).toEqual({
      maxAnimationFrames: 95,
      maxAnimationPixels: 25000000,
    });
  });
  it.each([
    { budget: '128 MiB', maxStagedBytes: 134217728, frames: 30, pixels: 8000000 },
    { budget: '512 MiB', maxStagedBytes: 536870912, frames: 190, pixels: 50000000 },
    {
      budget: '1 GiB with a higher limit for every animation',
      maxStagedBytes: 1073741824,
      maxAnimationPixels: 1000000000,
      frames: 461,
      pixels: 121000000,
    },
    { budget: '1 byte', maxStagedBytes: 1, frames: 1, pixels: 1 },
  ])(
    'allows animated HDR of $frames frames and $pixels pixels with $budget to stage',
    ({ maxStagedBytes, maxAnimationPixels, frames, pixels }) => {
      const { renditionProcessing } = parseAuthority({
        ...authorityFixture(),
        sourceOperations: { maxStagedBytes },
        renditionProcessing: maxAnimationPixels ? { maxAnimationPixels } : {},
      });
      expect(renditionProcessing.hdrAnimation).toEqual({
        maxAnimationFrames: frames,
        maxAnimationPixels: pixels,
      });
    }
  );
  it('allows shorter animated HDR when an upload may take more of the staged bytes', () => {
    const raw = authorityFixture();
    raw.assetTypes.picture.temporaryInput.maxBytes = 104857600;
    expect(parseAuthority(raw).renditionProcessing.hdrAnimation).toEqual({
      maxAnimationFrames: 68,
      maxAnimationPixels: 18000000,
    });
  });
  it('defaults the strict stored-input reuse quality gate and validates overrides', () => {
    const raw = authorityFixture();
    expect(parseAuthority(raw).renditionReuse).toEqual({
      lossyMaxPsnrLossDb: 0.5,
      lossyMaxP999IncreaseLevels: 4,
      losslessMinPsnrDb: 48,
      losslessMaxP999Levels: 4,
    });
    expect(
      parseAuthority({ ...raw, renditionReuse: { lossyMaxPsnrLossDb: 1, losslessMinPsnrDb: 40 } })
        .renditionReuse
    ).toEqual({
      lossyMaxPsnrLossDb: 1,
      lossyMaxP999IncreaseLevels: 4,
      losslessMinPsnrDb: 40,
      losslessMaxP999Levels: 4,
    });
    for (const renditionReuse of [
      { lossyMaxPsnrLossDb: -0.1 },
      { lossyMaxPsnrLossDb: 10.1 },
      { lossyMaxP999IncreaseLevels: -1 },
      { lossyMaxP999IncreaseLevels: 1.5 },
      { lossyMaxP999IncreaseLevels: 256 },
      { losslessMinPsnrDb: 19.9 },
      { losslessMinPsnrDb: 100.1 },
      { losslessMaxP999Levels: -1 },
      { losslessMaxP999Levels: 256 },
      { extra: true },
    ])
      expect(() => parseAuthority({ ...raw, renditionReuse })).toThrow();
  });
  it('gives only an application granted Owner erasure a route for it', () => {
    const raw = authorityFixture();
    raw.applications.user.allowedOperations.push('erase-owner');
    const { user, wallpaper } = parseAuthority(raw).applications;
    expect(user?.eraseOwnerSubject).toBe('asset.commands.user.erase-owner');
    expect(wallpaper).not.toHaveProperty('eraseOwnerSubject');
  });
  it('computes order-independent non-secret configuration identity and rejects unsafe routing', () => {
    const raw = authorityFixture();
    const parsed = parseAuthority(raw);
    expect(
      parseAuthority({
        ...raw,
        operatorNotification: { ...raw.operatorNotification, token: 'another-token' },
      }).identity
    ).toBe(parsed.identity);
    expect(parsed.applications.wallpaper?.createSubject).toBe('asset.commands.wallpaper.create');
    expect(parsed.applications.user?.resultSubject).toBe('asset.results.user');
    expect(
      parseAuthority({
        ...raw,
        assetTypes: { picture: raw.assetTypes.picture, wallpaper: raw.assetTypes.wallpaper },
      }).identity
    ).toBe(parsed.identity);
    expect(
      parseAuthority({
        ...raw,
        broker: { ...raw.broker, service: { ...raw.broker.service, password: 'rotated-secret' } },
      }).identity
    ).toBe(parsed.identity);
    expect(parseAuthority({ ...raw, revision: 'test-2' }).identity).not.toBe(parsed.identity);
    expect(() =>
      parseAuthority({ ...raw, applications: { 'bad.*': raw.applications.user } })
    ).toThrow();
    expect(() =>
      parseAuthority({
        ...raw,
        applications: { user: { ...raw.applications.user, allowedTypes: ['missing'] } },
      })
    ).toThrow();
    expect(() =>
      parseAuthority({
        ...raw,
        applications: { user: { ...raw.applications.user, ownerNamespace: 'unverified' } },
      })
    ).toThrow();
    expect(() =>
      parseAuthority({
        ...raw,
        identityProviders: {
          clerk: { ...raw.identityProviders.clerk, jwksUrl: 'http://attacker.test/keys' },
        },
      })
    ).toThrow();
  });
});
