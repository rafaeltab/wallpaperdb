import { expect, it } from 'vitest';
import { describeOriginal, detailShortcut, shareWallpaperLink } from '@/features/wallpaper-details';
import { capabilityTests } from '../helpers/tags';
it('maps shortcuts to available actions and ignores typing', capabilityTests, () => {
  const state = { panelOpen: true, loaded: true, downloadable: true };
  expect(detailShortcut('I', false, state)).toEqual({ kind: 'toggle-panel' });
  expect(detailShortcut('Escape', false, state)).toEqual({ kind: 'close-panel' });
  expect(detailShortcut('Escape', false, { ...state, panelOpen: false })).toBeUndefined();
  expect(detailShortcut('D', false, state)).toEqual({ kind: 'download' });
  expect(detailShortcut('d', false, { ...state, downloadable: false })).toBeUndefined();
  expect(detailShortcut('s', false, state)).toEqual({ kind: 'share' });
  expect(detailShortcut('s', false, { ...state, loaded: false })).toBeUndefined();
  expect(detailShortcut('s', true, state)).toBeUndefined();
  expect(detailShortcut('ArrowRight', false, state)).toBeUndefined();
});
it('describes every fact Asset knows about an original', capabilityTests, () => {
  const values = (facts: Partial<Parameters<typeof describeOriginal>[0]>) =>
    describeOriginal({
      format: 'png',
      motion: 'static',
      range: 'sdr',
      gamut: 'p3',
      depth: { kind: 'single', bits: 16 },
      alpha: 'opaque',
      ...facts,
    }).map(({ value }) => value);
  expect(values({})).toEqual(['PNG', 'Still', 'SDR', 'Display P3', '16-bit', 'None']);
  expect(
    values({
      format: 'jpg',
      motion: 'animated',
      range: 'hdr',
      gamut: 'rec2020',
      depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
      alpha: 'fractional',
    })
  ).toEqual(['JPG', 'Animated', 'HDR', 'Rec. 2020', '8-bit base, 8-bit gain map', 'Yes']);
});
it('calls every fact Asset does not know unknown', capabilityTests, () => {
  expect(
    describeOriginal({
      format: 'png',
      motion: 'static',
      range: null,
      gamut: null,
      depth: null,
      alpha: null,
    })
  ).toEqual([
    { label: 'Format', value: 'PNG' },
    { label: 'Motion', value: 'Still' },
    { label: 'Dynamic range', value: 'Unknown' },
    { label: 'Colors', value: 'Unknown' },
    { label: 'Color depth', value: 'Unknown' },
    { label: 'Transparency', value: 'Unknown' },
  ]);
});
it('uses native sharing and falls back to copying on native failure', capabilityTests, async () => {
  const shared: string[] = [];
  const copied: string[] = [];
  const port = {
    share: async (url: string) => {
      shared.push(url);
    },
    copy: async (url: string) => {
      copied.push(url);
    },
  };
  expect(await shareWallpaperLink('link', port)).toBe('shared');
  expect(copied).toEqual([]);
  expect(
    await shareWallpaperLink('link', {
      ...port,
      share: async () => {
        throw Error('Unavailable');
      },
    })
  ).toBe('copied');
  expect(copied).toEqual(['link']);
});
it('reports clipboard failures when native sharing is unavailable', capabilityTests, async () => {
  expect(
    await shareWallpaperLink('link', {
      copy: async () => {
        throw Error('Denied');
      },
    })
  ).toBe('failed');
});
