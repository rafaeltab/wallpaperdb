import { describe, expect, it } from 'vitest';
import {
  normalizeRenditionRequest,
  resolveMaterializationGeometry,
  type SourceFacts,
} from '../src/capabilities/sources/index.js';
import { functionalDetailTests } from './helpers/tags.js';

function facts(width: number, height: number): SourceFacts {
  return {
    model: 'sdr-jpeg',
    mimeType: 'image/jpeg',
    width,
    height,
    byteLength: 1024,
    digest: 'a'.repeat(64),
    hasAlpha: false,
    orientation: 1,
  };
}

function request(input: Record<string, unknown>) {
  const parsed = normalizeRenditionRequest(input);
  if (parsed.kind !== 'valid') throw new Error(parsed.reason);
  return parsed.request;
}

describe('resolveMaterializationGeometry', functionalDetailTests, () => {
  it.each([
    ['both axes inherit', facts(3840, 2160), {}, { width: 3840, height: 2160, exact: true }],
    [
      'single width inherit',
      facts(3840, 2158),
      { w: '1920' },
      { width: 1920, height: 1079, exact: false },
    ],
    [
      'single width inherit with explicit fit',
      facts(3840, 2160),
      { w: '1920', fit: 'inside' },
      { width: 1920, height: 1080, exact: false },
    ],
    [
      'exact 3:2 matching pair with omitted fit',
      facts(3000, 2000),
      { w: '1920', h: '1280' },
      { width: 1920, height: 1280, exact: false },
    ],
    [
      'exact 3:2 matching pair with same-ratio no-effect fit=inside',
      facts(3000, 2000),
      { w: '1920', h: '1280', fit: 'inside' },
      { width: 1920, height: 1280, exact: false },
    ],
    [
      'exact 3:2 matching pair with same-ratio no-effect fit=contain',
      facts(3000, 2000),
      { w: '1920', h: '1280', fit: 'contain' },
      { width: 1920, height: 1280, exact: false },
    ],
    [
      'exact 3:2 matching pair with same-ratio no-effect fit=cover',
      facts(3000, 2000),
      { w: '1920', h: '1280', fit: 'cover' },
      { width: 1920, height: 1280, exact: false },
    ],
    [
      'exact 3:2 matching pair with same-ratio no-effect fit=fill',
      facts(3000, 2000),
      { w: '1920', h: '1280', fit: 'fill' },
      { width: 1920, height: 1280, exact: false },
    ],
    [
      'allowed one-pixel correction with omitted fit (3840x2158 -> 1920x1080)',
      facts(3840, 2158),
      { w: '1920', h: '1080' },
      { width: 1920, height: 1080, exact: false },
    ],
    [
      'allowed one-pixel correction with explicit fit (3840x2158 -> 1920x1080)',
      facts(3840, 2158),
      { w: '1920', h: '1080', fit: 'contain' },
      { width: 1920, height: 1080, exact: false },
    ],
  ])('admits %s for full-frame proportional materialization', (_name, src, query, expected) => {
    expect(resolveMaterializationGeometry(request(query), src, src)).toEqual(expected);
  });

  it.each([
    [
      'different ratio 3:2 -> 1920x1080 with omitted fit',
      facts(3000, 2000),
      { w: '1920', h: '1080' },
    ],
    [
      'different ratio rescued by fit=inside',
      facts(3000, 2000),
      { w: '1920', h: '1080', fit: 'inside' },
    ],
    [
      'different ratio rescued by fit=contain',
      facts(3000, 2000),
      { w: '1920', h: '1080', fit: 'contain' },
    ],
    [
      'different ratio rescued by fit=cover',
      facts(3000, 2000),
      { w: '1920', h: '1080', fit: 'cover' },
    ],
    [
      'different ratio rescued by fit=fill',
      facts(3000, 2000),
      { w: '1920', h: '1080', fit: 'fill' },
    ],
    ['two pixels off with omitted fit', facts(3840, 2158), { w: '1920', h: '1081' }],
    [
      'two pixels off with fit=contain',
      facts(3840, 2158),
      { w: '1920', h: '1081', fit: 'contain' },
    ],
    ['two pixels off with fit=cover', facts(3840, 2158), { w: '1920', h: '1081', fit: 'cover' }],
    ['two pixels off with fit=fill', facts(3840, 2158), { w: '1920', h: '1081', fit: 'fill' }],
    [
      '1920x1079 enlarged to 1920x1080 via omitted fit',
      facts(1920, 1079),
      { w: '1920', h: '1080' },
    ],
    [
      '1920x1079 with 1920x1080 fit=inside',
      facts(1920, 1079),
      { w: '1920', h: '1080', fit: 'inside' },
    ],
    [
      '1920x1080 with 1920x1920 fit=inside',
      facts(1920, 1080),
      { w: '1920', h: '1920', fit: 'inside' },
    ],
    [
      '640x480 enlarged to 1920x1080 via fit=contain',
      facts(640, 480),
      { w: '1920', h: '1080', fit: 'contain' },
    ],
    [
      'derived zero dimension rescued by fit=cover',
      facts(4000, 1000),
      { w: '1', h: '1', fit: 'cover' },
    ],
    [
      'derived zero dimension rescued by fit=fill',
      facts(4000, 1000),
      { w: '1', h: '1', fit: 'fill' },
    ],
  ])('excludes %s from materialization', (_name, src, query) => {
    expect(resolveMaterializationGeometry(request(query), src, src)).toBeUndefined();
  });
});
