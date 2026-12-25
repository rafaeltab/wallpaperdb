import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { uiCompositionTests } from '../helpers/tags';
import { renderBrowse } from '../helpers/browse';

const everything =
  '/?profileId=user_Ada&format=avif&range=hdr&motion=animated&transparency=transparent' +
  '&sizeAndShape=3840x2160&color=%23FF0000&after=old_cursor';
const everyFilter = {
  profileId: 'user_Ada',
  format: 'avif',
  range: 'hdr',
  motion: 'animated',
  transparency: 'transparent',
  sizeAndShape: '3840x2160',
  color: '#FF0000',
};

/** Answers every search with no Wallpapers and records its variables. */
function emptyCatalogue() {
  const searches: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      if (request.operationName === 'SearchWallpapers') searches.push(request.variables);
      const pageInfo = { hasNextPage: false, hasPreviousPage: false, endCursor: null };
      return new Response(
        JSON.stringify({ data: { profile: null, searchWallpapers: { edges: [], pageInfo } } }),
        { headers: { 'content-type': 'application/json' } }
      );
    })
  );
  return searches;
}
const chooser = (selection: string) =>
  screen.getByRole('button', { name: `Size and shape: ${selection}` });
const group = (name: string) => within(screen.getByRole('group', { name }));

describe('Rendition filters', uiCompositionTests, () => {
  afterEach(() => vi.unstubAllGlobals());

  it('combines one choice of each kind into one search and one address', async () => {
    const searches = emptyCatalogue();
    const user = userEvent.setup();
    const { router, close } = renderBrowse('/?after=old_cursor');
    try {
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      for (const [kind, choice] of [
        ['Format', 'AVIF'],
        ['Dynamic range', 'HDR'],
        ['Motion', 'Animated'],
        ['Transparency', 'Transparent'],
      ]) {
        expect(group(kind).getByRole('button', { name: 'Any', pressed: true })).toBeVisible();
        await user.click(group(kind).getByRole('button', { name: choice }));
        await waitFor(() =>
          expect(group(kind).getByRole('button', { name: choice, pressed: true })).toBeVisible()
        );
      }
      expect(router.state.location.search).toEqual({
        format: 'avif',
        range: 'hdr',
        motion: 'animated',
        transparency: 'transparent',
      });
      await waitFor(() =>
        expect(searches.at(-1)).toEqual({
          first: 20,
          after: null,
          filter: {
            rendition: {
              format: 'AVIF',
              range: 'HDR',
              motion: 'ANIMATED',
              transparency: 'TRANSPARENT',
            },
          },
        })
      );
    } finally {
      close();
    }
  });

  it.each([
    ['Format', 'format'],
    ['Dynamic range', 'range'],
    ['Motion', 'motion'],
    ['Transparency', 'transparency'],
  ] as const)('clears only %s', async (name, key) => {
    emptyCatalogue();
    const user = userEvent.setup();
    const { router, close } = renderBrowse(everything);
    try {
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      await user.click(group(name).getByRole('button', { name: 'Any' }));
      const { [key]: _cleared, ...others } = everyFilter;
      await waitFor(() => expect(router.state.location.search).toEqual(others));
    } finally {
      close();
    }
  });

  it('replaces a preset with a ratio and clears both without changing the other filters', async () => {
    const searches = emptyCatalogue();
    const user = userEvent.setup();
    const { router, close } = renderBrowse(everything);
    const searched = (coverage?: object) =>
      waitFor(() =>
        expect(searches.at(-1)).toMatchObject({
          after: null,
          filter: {
            profileId: 'user_Ada',
            rendition: {
              format: 'AVIF',
              range: 'HDR',
              motion: 'ANIMATED',
              transparency: 'TRANSPARENT',
              ...(coverage && { coverage }),
            },
          },
          sort: { color: { targets: [{ color: '#FF0000' }] } },
        })
      );
    try {
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      await user.click(chooser('3840 × 2160 or larger'));
      const active = within(screen.getByRole('dialog')).getAllByRole('button', { pressed: true });
      expect(active.map(({ textContent }) => textContent)).toEqual(['3840 × 2160']);
      await user.click(screen.getByRole('button', { name: '9:16' }));
      await searched({ aspectRatio: { width: 9, height: 16 } });
      expect(searches.at(-1)).not.toHaveProperty('filter.rendition.coverage.minWidth');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(router.state.location.search).toEqual({ ...everyFilter, sizeAndShape: '9-16' });

      await user.click(chooser('9:16, any size'));
      await user.click(screen.getByRole('button', { name: 'Any size and shape' }));
      await waitFor(() => expect(searches.at(-1)).not.toHaveProperty('filter.rendition.coverage'));
      await searched();
      const { sizeAndShape: _cleared, ...others } = everyFilter;
      expect(router.state.location.search).toEqual(others);
      expect(chooser('Any size and shape')).toBeVisible();
    } finally {
      close();
    }
  });

  it('keeps the selection of an empty result until everything is cleared', async () => {
    const searches = emptyCatalogue();
    const user = userEvent.setup();
    const { router, close } = renderBrowse(everything);
    try {
      expect(await screen.findByText('Dynamic range: HDR')).toBeVisible();
      for (const label of [
        'Format: AVIF',
        'Motion: Animated',
        'Transparency: Transparent',
        'Size and shape: 3840 × 2160 or larger',
        'Color: #FF0000',
      ])
        expect(screen.getByText(label)).toBeVisible();
      expect(router.state.location.search).toMatchObject(everyFilter);
      await user.click(screen.getByRole('button', { name: 'Clear all filters' }));
      await waitFor(() => expect(router.state.location.search).toEqual({}));
      await waitFor(() => expect(searches.at(-1)).toEqual({ first: 20, after: null }));
      expect(screen.queryByRole('button', { name: 'Clear all filters' })).not.toBeInTheDocument();
      expect(screen.queryByText('Format: AVIF')).not.toBeInTheDocument();
      await act(async () => router.history.back());
      expect(await screen.findByText('Format: AVIF')).toBeVisible();
    } finally {
      close();
    }
  });

  it('takes an unrelated address parameter for no filter', async () => {
    emptyCatalogue();
    const user = userEvent.setup();
    const { close } = renderBrowse('/?utm_source=newsletter');
    try {
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      expect(group('Format').getByRole('button', { name: 'Any', pressed: true })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Clear all filters' })).not.toBeInTheDocument();
      expect(screen.queryByText('No wallpapers match these filters.')).not.toBeInTheDocument();
    } finally {
      close();
    }
  });
});
