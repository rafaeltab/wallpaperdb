import { describe, expect, it } from 'vitest';
import { AliasScope, createAliasScope, MAX_HANDLE_LENGTH } from './dsl/domain/aliases.js';
import { functionalDetailTests } from './tags.js';

const VALID_HANDLE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const VALID_INDEX_PATTERN = /^[a-z][a-z0-9_-]*$/;

describe('AliasScope', functionalDetailTests, () => {
  it('maps logical names deterministically within a scope and disjointly across scopes', () => {
    const first = createAliasScope();
    const second = createAliasScope();

    expect(first.prefix).not.toBe(second.prefix);
    expect(first.id('kept')).toBe(first.id('kept'));
    expect(first.wallpaper('kept')).toBe(first.wallpaper('kept'));
    expect(first.profile('owner')).toBe(first.profile('owner'));
    expect(first.handle('artist')).toBe(first.handle('artist'));
    expect(first.asset('kept')).toBe(first.asset('kept'));
    expect(first.source('kept')).toBe(first.source('kept'));
    expect(first.event('published')).toBe(first.event('published'));
    expect(first.index('wallpapers')).toBe(first.index('wallpapers'));

    expect(first.id('kept')).not.toBe(second.id('kept'));
    expect(first.wallpaper('kept')).not.toBe(second.wallpaper('kept'));
    expect(first.profile('owner')).not.toBe(second.profile('owner'));
    expect(first.handle('artist')).not.toBe(second.handle('artist'));
    expect(first.asset('kept')).not.toBe(second.asset('kept'));
    expect(first.source('kept')).not.toBe(second.source('kept'));
    expect(first.event('published')).not.toBe(second.event('published'));
    expect(first.index('wallpapers')).not.toBe(second.index('wallpapers'));
  });

  it('preserves exact lexicographic and code-unit ordering across logical names', () => {
    const ids = createAliasScope();
    const ordered = ['01', '02', '10', 'B-upper', 'a', 'a-2', 'b', 'tie-a', 'tie-z'];

    expect(ordered.map((name) => ids.id(name))).toEqual(
      [...ordered.map((name) => ids.id(name))].sort()
    );
    expect(ordered.map((name) => ids.wallpaper(name))).toEqual(
      [...ordered.map((name) => ids.wallpaper(name))].sort()
    );
    expect(ordered.map((name) => ids.profile(name))).toEqual(
      [...ordered.map((name) => ids.profile(name))].sort()
    );
    expect(ordered.map((name) => ids.asset(name))).toEqual(
      [...ordered.map((name) => ids.asset(name))].sort()
    );
    expect(ordered.map((name) => ids.source(name))).toEqual(
      [...ordered.map((name) => ids.source(name))].sort()
    );
    expect(ordered.map((name) => ids.event(name))).toEqual(
      [...ordered.map((name) => ids.event(name))].sort()
    );
    expect(ids.profile('B-profile') < ids.profile('a-profile')).toBe(true);
  });

  it('emits domain-valid prefixes for wallpapers, profiles, and assets', () => {
    const ids = createAliasScope();
    expect(ids.wallpaper('kept').startsWith('wlpr_')).toBe(true);
    expect(ids.profile('owner').startsWith('prof_')).toBe(true);
    expect(ids.asset('kept').startsWith('asset_')).toBe(true);
    expect(ids.source('kept').startsWith('source_')).toBe(true);

    expect(ids.unaliasWallpaper(ids.wallpaper('kept'))).toBe('kept');
    expect(ids.unaliasProfile(ids.profile('owner-kept'))).toBe('owner-kept');
    expect(ids.unaliasAsset(ids.asset('kept'))).toBe('kept');
    expect(ids.unaliasSource(ids.source('kept'))).toBe('kept');
  });

  it('emits valid profile handles that preserve prefix relationships and handle constraints', () => {
    const ids = createAliasScope();
    const cases = ['artist', 'aurora', 'aurora-ridge', '1st-artist', 'a'.repeat(MAX_HANDLE_LENGTH)];

    for (const input of cases) {
      const handle = ids.handle(input);
      expect(handle).toMatch(VALID_HANDLE_PATTERN);
      expect(handle.length).toBeLessThanOrEqual(MAX_HANDLE_LENGTH);
    }

    expect(ids.handle('aurora-ridge').startsWith(ids.handle('aurora'))).toBe(true);
    expect(ids.handle('a') < ids.handle('b')).toBe(true);
    expect(ids.handle('constellation-01') < ids.handle('constellation-02')).toBe(true);
  });

  it.each([
    '',
    '---',
    '  My_Handle--1! ',
    'Café Artist',
    'UPPERCASE',
    'artist_1',
    '@artist',
    '-artist',
    'artist-',
    'artist--1',
    'a'.repeat(MAX_HANDLE_LENGTH + 1),
  ])('rejects the logical handle %j instead of rewriting it', (invalid) => {
    expect(() => createAliasScope().handle(invalid)).toThrow('Invalid logical handle');
  });

  it('looks up a query that is too long for a handle without mistaking it for one', () => {
    const ids = createAliasScope();
    const tooLong = 'a'.repeat(MAX_HANDLE_LENGTH + 1);

    expect(ids.handleQuery(tooLong)).toBe(`${ids.prefix}-${tooLong}`);
  });

  it('compacts oversized handles within the maximum handle length and restores the logical handle on unalias', () => {
    const ids = createAliasScope();
    const longA = `${'very-long-handle-segment-'.repeat(2)}alpha-handle`;
    const longB = `${'very-long-handle-segment-'.repeat(2)}bravo-handle`;

    expect(longA.length).toBe(62);
    const handleA = ids.handle(longA);
    const handleB = ids.handle(longB);

    expect(handleA).toMatch(VALID_HANDLE_PATTERN);
    expect(handleB).toMatch(VALID_HANDLE_PATTERN);
    expect(handleA.length).toBeLessThanOrEqual(MAX_HANDLE_LENGTH);
    expect(handleB.length).toBeLessThanOrEqual(MAX_HANDLE_LENGTH);
    expect(handleA).not.toBe(handleB);
    expect(ids.handle(longA)).toBe(handleA);
    expect(ids.unaliasHandle(handleA)).toBe(longA);
    expect(ids.unaliasHandle(handleB)).toBe(longB);
    expect(ids.unaliasHandle(ids.handleQuery(longA.toUpperCase()))).toBe(longA.toUpperCase());
  });

  it('preserves uppercase and mixed-case lookup intent in handleQuery without slugifying invalid syntax', () => {
    const ids = createAliasScope();

    expect(ids.handleQuery('artist')).toBe(ids.handle('artist'));
    expect(ids.handleQuery('ARTIST')).toBe(ids.handle('artist').toUpperCase());
    expect(ids.handleQuery('Former-Artist')).toBe(`${ids.prefix}-Former-Artist`);
    expect(ids.handleQuery('Former-Artist').toLowerCase()).toBe(ids.handle('former-artist'));
    expect(ids.unaliasHandle(ids.handleQuery('ARTIST'))).toBe('ARTIST');

    const canonical = ids.handle('artist-1');
    for (const malformed of ['artist_1', ' artist-1 ', '@artist-1', 'artist--1']) {
      expect(ids.handleQuery(malformed).toLowerCase()).not.toBe(canonical);
    }
  });

  it('leaves handle queries that already name the scope, and empty ones, as they are', () => {
    const ids = createAliasScope();

    for (const query of [ids.handle('artist'), ids.token('needle').toUpperCase(), '']) {
      expect(ids.handleQuery(query)).toBe(query);
    }
  });

  it('emits valid lowercase OpenSearch index names and single-word search tokens', () => {
    const ids = createAliasScope();

    expect(ids.index('ISO-Dates|Strict')).toMatch(VALID_INDEX_PATTERN);
    expect(ids.token()).toBe(ids.prefix);
    expect(ids.token('Case-Match')).toBe(`${ids.prefix}casematch`);
    expect(ids.token('Case-Match')).toMatch(/^[a-z0-9]+$/);
  });

  it('rejects empty or invalid inputs loudly', () => {
    const ids = createAliasScope();

    expect(() => new AliasScope('BAD-PREFIX')).toThrow();
    expect(() => ids.id('')).toThrow();
    expect(() => ids.wallpaper('')).toThrow();
    expect(() => ids.profile('')).toThrow();
    expect(() => ids.index('!!!')).toThrow();
    expect(() => ids.token('---')).toThrow();
  });

  it('leaves identifiers from outside the scope untouched when unaliasing', () => {
    const first = createAliasScope();
    const second = createAliasScope();
    const foreign = second.wallpaper('kept');

    expect(first.unaliasWallpaper(foreign)).toBe(foreign);
    expect(first.unaliasAsset(second.asset('kept'))).toBe(second.asset('kept'));
    expect(first.unaliasSource(second.source('kept'))).toBe(second.source('kept'));
  });

  it('leaves an identifier of another kind untouched, so a mixed-up field stays visible', () => {
    const ids = createAliasScope();

    expect(ids.unaliasWallpaper(ids.asset('kept'))).toBe(ids.asset('kept'));
    expect(ids.unaliasProfile(ids.handle('artist'))).toBe(ids.handle('artist'));
    expect(ids.unaliasAsset(ids.source('kept'))).toBe(ids.source('kept'));
    expect(ids.unaliasSource(ids.asset('kept'))).toBe(ids.asset('kept'));
  });
});
