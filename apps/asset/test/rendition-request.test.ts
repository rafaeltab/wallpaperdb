import { describe, expect, it } from 'vitest';
import { normalizeRenditionRequest } from '../src/capabilities/sources/index.js';
import { functionalDetailTests } from './helpers/tags.js';

const defaults = {
  width: 'inherit',
  height: 'inherit',
  format: 'preserve',
  motion: 'preserve',
  range: 'preserve',
  gamut: 'preserve',
  depth: 'auto',
  transparency: 'preserve',
};

describe('normalizeRenditionRequest', functionalDetailTests, () => {
  it('applies every default once for an empty request', () => {
    expect(normalizeRenditionRequest({})).toEqual({ kind: 'valid', request: defaults });
  });

  it('accepts HTTP text and typed configuration values alike', () => {
    const text = normalizeRenditionRequest({
      w: '1920',
      height: 'preserve',
      format: 'webp',
      fit: 'contain',
      padding: '#FFAA00',
      motion: 'static',
      range: 'sdr',
      gamut: 'p3',
      depth: '10',
      transparency: 'rgb(1,2,255)',
    });
    const typed = normalizeRenditionRequest({
      width: 1920,
      h: 'preserve',
      format: 'webp',
      fit: 'contain',
      padding: '#ffaa00',
      motion: 'static',
      range: 'sdr',
      gamut: 'p3',
      depth: 10,
      transparency: '#0102ff',
    });
    const expected = {
      kind: 'valid',
      request: {
        width: 1920,
        height: 'preserve',
        format: 'webp',
        fit: 'contain',
        padding: '#ffaa00',
        motion: 'static',
        range: 'sdr',
        gamut: 'p3',
        depth: 10,
        transparency: '#0102ff',
      },
    };
    expect(text).toEqual(expected);
    expect(typed).toEqual(expected);
  });

  it('defaults contain padding to opaque black and keeps explicit transparent padding', () => {
    expect(normalizeRenditionRequest({ fit: 'contain' })).toEqual({
      kind: 'valid',
      request: { ...defaults, fit: 'contain', padding: '#000000' },
    });
    expect(normalizeRenditionRequest({ fit: 'contain', padding: 'transparent' })).toEqual({
      kind: 'valid',
      request: { ...defaults, fit: 'contain', padding: 'transparent' },
    });
  });

  it.each(['inside', 'cover', 'fill'])('leaves padding absent for %s fit', (fit) => {
    expect(normalizeRenditionRequest({ fit })).toEqual({
      kind: 'valid',
      request: { ...defaults, fit },
    });
  });

  it.each(['inherit', 'preserve', 'coerce'])(
    'accepts transparency %s and explicit depth preserve distinct from omission',
    (value) => {
      expect(normalizeRenditionRequest({ transparency: value, depth: 'preserve' })).toEqual({
        kind: 'valid',
        request: { ...defaults, transparency: value, depth: 'preserve' },
      });
    }
  );

  it.each([
    ['unknown selector', { quality: '80' }],
    ['duplicate selector', { w: ['10', '10'] }],
    ['both width aliases', { w: '10', width: '10' }],
    ['both height aliases', { h: '10', height: '10' }],
    ['zero dimension', { w: '0' }],
    ['negative dimension', { h: -1 }],
    ['fractional dimension', { w: '1.5' }],
    ['leading zero dimension', { w: '010' }],
    ['unsafe dimension', { w: '9007199254740993' }],
    ['empty dimension', { w: '' }],
    ['fractional typed dimension', { width: 1.5 }],
    ['unknown format', { format: 'jpeg' }],
    ['unknown fit', { fit: 'scale' }],
    ['padding without contain', { padding: '#000000' }],
    ['padding with cover', { fit: 'cover', padding: 'transparent' }],
    ['short hexadecimal color', { fit: 'contain', padding: '#fff' }],
    ['rgb channel above 255', { fit: 'contain', padding: 'rgb(256,0,0)' }],
    ['rgb with spaces', { transparency: 'rgb(1, 2, 3)' }],
    ['rgb percentage', { transparency: 'rgb(1%,2,3)' }],
    ['unknown motion', { motion: 'loop' }],
    ['unknown range', { range: 'pq' }],
    ['unknown gamut', { gamut: 'adobe' }],
    ['unsupported depth', { depth: '9' }],
    ['transparency keyword', { transparency: 'transparent' }],
    ['non-text value', { format: true }],
  ])('rejects %s', (_name, input) => {
    expect(normalizeRenditionRequest(input)).toEqual({
      kind: 'invalid',
      reason: expect.any(String),
    });
  });
});
