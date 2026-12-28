import { createHash, randomBytes } from 'node:crypto';

export const MAX_HANDLE_LENGTH = 64;

const BASE36_FOUR_DIGITS = 36 ** 4;
const VALID_SCOPE_PREFIX = /^[a-z][a-z0-9]+$/;
const VALID_HANDLE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const VALID_LOGICAL_HANDLE_QUERY = /^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/;
const HASH_SUFFIX_LENGTH = 8;

let nextScopeCounter = 0;

function createScopePrefix(): string {
  const sequence = (++nextScopeCounter).toString(36).padStart(2, '0');
  const random = (randomBytes(3).readUIntBE(0, 3) % BASE36_FOUR_DIGITS)
    .toString(36)
    .padStart(4, '0');
  return `t${sequence}${random}`;
}

function assertNonEmptyLogical(logical: string, kind: string): void {
  if (logical.length === 0) {
    throw new Error(`Expected a non-empty logical ${kind} name`);
  }
}

function slugifyHandle(logical: string): string {
  const slug = logical
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length === 0) {
    throw new Error(`Invalid logical handle: ${JSON.stringify(logical)}`);
  }
  return slug;
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, HASH_SUFFIX_LENGTH);
}

function slugifyIndex(logical: string): string {
  const slug = logical
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  if (slug.length === 0) {
    throw new Error(`Invalid logical index name: ${JSON.stringify(logical)}`);
  }
  return slug;
}

function slugifyToken(logical: string): string {
  const slug = logical
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
  if (slug.length === 0) {
    throw new Error(`Invalid logical token: ${JSON.stringify(logical)}`);
  }
  return slug;
}

export class AliasScope {
  readonly prefix: string;
  private readonly compactedHandles = new Map<string, string>();

  constructor(prefix = createScopePrefix()) {
    if (!VALID_SCOPE_PREFIX.test(prefix) || prefix.length > 16) {
      throw new Error(`Invalid alias scope prefix: ${JSON.stringify(prefix)}`);
    }
    this.prefix = prefix;
  }

  id(logical: string): string {
    assertNonEmptyLogical(logical, 'id');
    return `${this.prefix}-${logical}`;
  }

  wallpaper(logical: string): string {
    assertNonEmptyLogical(logical, 'wallpaper');
    return `wlpr_${this.prefix}_${logical}`;
  }

  profile(logical: string): string {
    assertNonEmptyLogical(logical, 'profile');
    return `prof_${this.prefix}_${logical}`;
  }

  asset(logical: string): string {
    assertNonEmptyLogical(logical, 'asset');
    return `asset_${this.prefix}_${logical}`;
  }

  source(logical: string): string {
    assertNonEmptyLogical(logical, 'source');
    return `source_${this.prefix}_${logical}`;
  }

  event(logical: string): string {
    assertNonEmptyLogical(logical, 'event');
    return `evt_${this.prefix}_${logical}`;
  }

  handle(logical: string): string {
    const slug = slugifyHandle(logical);
    const direct = `${this.prefix}-${slug}`;
    if (direct.length <= MAX_HANDLE_LENGTH) {
      return direct;
    }
    const maxStemLength = MAX_HANDLE_LENGTH - this.prefix.length - 1 - HASH_SUFFIX_LENGTH - 1;
    const stem = slug.slice(0, maxStemLength).replace(/-+$/g, '');
    const compacted =
      stem.length > 0
        ? `${this.prefix}-${stem}-${shortHash(slug)}`
        : `${this.prefix}-${shortHash(slug)}`;
    if (!VALID_HANDLE.test(compacted) || compacted.length > MAX_HANDLE_LENGTH) {
      throw new Error(`Generated invalid handle: ${compacted}`);
    }
    this.compactedHandles.set(compacted, slug);
    return compacted;
  }

  handleQuery(logical: string): string {
    if (!VALID_LOGICAL_HANDLE_QUERY.test(logical)) {
      return `${this.prefix}-${logical}`;
    }
    const canonical = this.handle(logical);
    const hasUpper = /[A-Z]/.test(logical);
    if (!hasUpper) return canonical;
    const hasLower = /[a-z]/.test(logical);
    if (!hasLower) return canonical.toUpperCase();
    const direct = `${this.prefix}-${logical}`;
    if (direct.length === canonical.length && direct.toLowerCase() === canonical) {
      return direct;
    }
    return `${canonical[0]?.toUpperCase() ?? ''}${canonical.slice(1)}`;
  }

  token(logical?: string): string {
    if (logical === undefined) return this.prefix;
    return `${this.prefix}${slugifyToken(logical)}`;
  }

  index(logical: string): string {
    return `${this.prefix}_${slugifyIndex(logical)}`;
  }

  unaliasWallpaper(physical: string): string {
    const wallpaperPrefix = `wlpr_${this.prefix}_`;
    if (physical.startsWith(wallpaperPrefix)) {
      return physical.slice(wallpaperPrefix.length);
    }
    return this.unalias(physical);
  }

  ownsProfile(physical: string): boolean {
    return physical.startsWith(`prof_${this.prefix}_`);
  }

  unaliasProfile(physical: string): string {
    const profilePrefix = `prof_${this.prefix}_`;
    if (physical.startsWith(profilePrefix)) {
      return physical.slice(profilePrefix.length);
    }
    const ownerPrefix = `owner-wlpr_${this.prefix}_`;
    if (physical.startsWith(ownerPrefix)) {
      return `owner-${physical.slice(ownerPrefix.length)}`;
    }
    return this.unalias(physical);
  }

  unaliasAsset(physical: string): string {
    const assetPrefix = `asset_${this.prefix}_`;
    if (physical.startsWith(assetPrefix)) {
      return physical.slice(assetPrefix.length);
    }
    const derivedPrefix = `asset-wlpr_${this.prefix}_`;
    if (physical.startsWith(derivedPrefix)) {
      return physical.slice(derivedPrefix.length);
    }
    return this.unalias(physical);
  }

  unaliasSource(physical: string): string {
    const sourcePrefix = `source_${this.prefix}_`;
    if (physical.startsWith(sourcePrefix)) {
      return physical.slice(sourcePrefix.length);
    }
    const derivedPrefix = `source-wlpr_${this.prefix}_`;
    if (physical.startsWith(derivedPrefix)) {
      return physical.slice(derivedPrefix.length);
    }
    return this.unalias(physical);
  }

  unaliasHandle(physical: string): string {
    const lower = physical.toLowerCase();
    const restored = this.compactedHandles.get(lower);
    if (restored !== undefined) {
      return physical === lower.toUpperCase() && /[a-z]/.test(lower)
        ? restored.toUpperCase()
        : restored;
    }
    const lowerPrefix = `${this.prefix}-`;
    if (lower.startsWith(lowerPrefix)) {
      return physical.slice(lowerPrefix.length);
    }
    return physical;
  }

  unalias(physical: string): string {
    const prefixes = [
      `wlpr_${this.prefix}_`,
      `prof_${this.prefix}_`,
      `asset_${this.prefix}_`,
      `source_${this.prefix}_`,
      `evt_${this.prefix}_`,
    ];
    for (const prefix of prefixes) {
      if (physical.startsWith(prefix)) {
        return physical.slice(prefix.length);
      }
    }
    return this.unaliasHandle(physical);
  }
}

export function createAliasScope(prefix?: string): AliasScope {
  return new AliasScope(prefix);
}
